import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config";
import { generateProject } from "../generate";
import { PRESETS, applyPreset } from "../presets";

/**
 * The machine froze while `implement` was running. On the next run the agent's half-written code looked like unrelated
 * uncommitted changes, so the tool only said "commit or stash them". Now a run records itself while it is in progress, the next
 * run recognises the leftovers as that feature's work, and `--resume` keeps them and tells the agent to finish them.
 */
const PROBE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("sdlc", "scripts/sdlc.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(eval(sys.argv[1], {"m": m, "Path": m.Path, "json": json})))
`;

type Sdlc = (...args: string[]) => { status: number | null; out: string };
type Py = (expr: string) => unknown;

const RECORD = join(".ai", "evidence", "implement-in-progress.json");

function withProject(run: (dir: string, py: Py, sdlc: Sdlc) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "scaffolder-resume-"));
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, encoding: "utf8" });
  try {
    for (const f of generateProject(applyPreset(defaultConfig(), PRESETS.find((p) => p.id === "flutter")!)).files) {
      const target = join(dir, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
    for (const fid of ["FEAT-001-notes", "FEAT-002-tags"]) {
      const at = join(dir, ".ai", "specs", fid);
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "prd.md"), [
        `# ${fid.slice(0, 8)}: Notes`, "", "Status: Accepted", "", "## 2. User stories & acceptance criteria",
        "- **AC-001** Given the app, when it is built, then `app/a.txt` exists.", "",
        "## 6. UI & design", "No UI change.", "", "## 7. API integration", "No API calls.", "",
      ].join("\n"));
      writeFileSync(join(at, "acceptance.json"), JSON.stringify({
        feature: fid.slice(0, 8), checks: [{ id: "CHK-001", name: "a", covers: ["AC-001"], type: "file", path: "app/a.txt" }],
      }));
    }
    writeFileSync(join(dir, "probe.py"), PROBE);
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const py: Py = (expr) => {
      const r = spawnSync("python3", ["-I", join(dir, "probe.py"), expr], { cwd: dir, encoding: "utf8", timeout: 60_000 });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(r.stderr);
      return JSON.parse(r.stdout.trim().split("\n").pop()!);
    };
    const sdlc: Sdlc = (...args) => {
      const r = spawnSync("python3", ["-I", join(dir, "scripts", "sdlc.py"), ...args], {
        cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, NO_COLOR: "1" },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    run(dir, py, sdlc);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What a run that was killed halfway leaves behind: its record (a process that no longer exists) and part of its work. */
function cutOff(dir: string, py: Py, feature: string, extra: object = {}): void {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  mkdirSync(join(dir, ".ai", "evidence"), { recursive: true });
  writeFileSync(join(dir, RECORD), JSON.stringify({
    feature, specDir: `.ai/specs/${feature}-x`, base: head, run: "r", started: "2026-12-01 10:00",
    pid: 2 ** 22 + 12345, host: py("m.platform.node()"), boot: py("m.boot_id()"), ...extra,
  }));
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app", "a.txt"), "half of it\n");
}

const promptOf = (dir: string, out: string) => readFileSync(join(dir, /prompt\s+:\s+(\S+implement\.prompt\.md)/.exec(out)![1]), "utf8");

const hasPython = spawnSync("python3", ["--version"]).error === undefined;
const it_ = hasPython ? it : it.skip;

describe("sdlc implement --resume: a run that was cut off is continued, not stashed", () => {
  it_("recognises the leftovers of a run that was cut off and offers --resume", () => {
    withProject((dir, py, sdlc) => {
      cutOff(dir, py, "FEAT-001");
      const plain = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run");
      expect(plain.status, plain.out).toBe(2);
      expect(plain.out).toContain("probably the work of the last `implement FEAT-001`, which was cut off");
      expect(plain.out).toContain("implement FEAT-001 --resume");
      expect(readFileSync(join(dir, "app", "a.txt"), "utf8")).toBe("half of it\n");

      const resumed = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run", "--resume");
      expect(resumed.status, resumed.out).toBe(0);
      expect(resumed.out).toContain("resuming the run of FEAT-001 that was cut off");
      const prompt = promptOf(dir, resumed.out);
      expect(prompt).toContain("## Resuming unfinished work");
      expect(prompt).toContain("- A `app/a.txt`");
      expect(prompt).toContain("Do not start over");
    });
  });

  it_("says how an earlier run ended, and points at the feature the leftovers belong to", () => {
    withProject((dir, py, sdlc) => {
      cutOff(dir, py, "FEAT-002", { ended: "got stuck before it passed" });
      const other = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run");
      expect(other.status, other.out).toBe(2);
      expect(other.out).toContain("probably the work of `implement FEAT-002`, which got stuck before it passed");
      const wrong = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run", "--resume");
      expect(wrong.status, wrong.out).toBe(2);
      expect(wrong.out).toContain("The run that was cut off was `implement FEAT-002`, not FEAT-001");
    });
  });

  it_("works for leftovers from before runs were recorded", () => {
    withProject((dir, _py, sdlc) => {
      mkdirSync(join(dir, "app"), { recursive: true });
      writeFileSync(join(dir, "app", "a.txt"), "half of it\n");
      const plain = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run");
      expect(plain.status, plain.out).toBe(2);
      expect(plain.out).toContain("If they are an unfinished earlier attempt at FEAT-001");
      const resumed = sdlc("implement", "FEAT-001", "--agent", "cat", "--dry-run", "--resume");
      expect(resumed.status, resumed.out).toBe(0);
      expect(resumed.out).toContain("no earlier run of FEAT-001 is recorded here");
      expect(promptOf(dir, resumed.out)).toContain("- A `app/a.txt`");
    });
  });

  it_("refuses while the recorded run is really still going, but not after a reboot", () => {
    withProject((dir, py, sdlc) => {
      cutOff(dir, py, "FEAT-001", { pid: process.pid });
      const live = sdlc("implement", "FEAT-001", "--agent", "cat", "--resume");
      expect(live.status, live.out).toBe(2);
      expect(live.out).toContain("is still running in this project");
      // only Linux can tell a reboot apart (boot_id); elsewhere the process id decides
      const afterReboot = py(`m.in_progress_alive({"pid": ${process.pid}, "host": m.platform.node(), "boot": "before-the-reboot"})`);
      expect(afterReboot).toBe(py("m.boot_id()") === "");
    });
  });

  it_("forgets a run once it passes, and records how any other run ended", () => {
    withProject((dir, py) => {
      cutOff(dir, py, "FEAT-001");
      expect(py('m.end_in_progress("FEAT-001", m.EXIT_STUCK)')).toBe(3);
      expect(JSON.parse(readFileSync(join(dir, RECORD), "utf8")).ended).toBe("got stuck before it passed");
      expect(py('m.end_in_progress("FEAT-002", m.EXIT_OK)'), "another feature's ending leaves the record alone").toBe(0);
      expect(existsSync(join(dir, RECORD))).toBe(true);
      expect(py('m.end_in_progress("FEAT-001", m.EXIT_OK)')).toBe(0);
      expect(existsSync(join(dir, RECORD))).toBe(false);
    });
  });
});
