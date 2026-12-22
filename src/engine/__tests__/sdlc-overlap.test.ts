import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config";
import { generateProject } from "../generate";
import { PRESETS, applyPreset } from "../presets";
import type { ScaffolderConfig } from "../config";

/**
 * Two specs describing the same behaviour (a FEAT-001 username login already in the repository, and a new PRD whose
 * FEAT-002 wants an email login) used to both stay in force: the agent could not edit FEAT-001, so it wrote FEAT-002 to
 * "replace parts of" it, and FEAT-001's checks failed as soon as the new code landed. Now the draft must list the overlap,
 * the tool finds the ones it missed, `implement` waits for a person, and `supersede` records the decision.
 */
const PROBE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("sdlc", "scripts/sdlc.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(eval(sys.argv[1], {"m": m, "Path": m.Path, "json": json})))
`;

type Sdlc = (...args: string[]) => { status: number | null; out: string };
type Py = (expr: string) => unknown;

function withProject(cfg: ScaffolderConfig, run: (dir: string, py: Py, sdlc: Sdlc) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "scaffolder-overlap-"));
  try {
    for (const f of generateProject(cfg).files) {
      const target = join(dir, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.content);
    }
    writeFileSync(join(dir, "probe.py"), PROBE);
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

const flutter = () => applyPreset(defaultConfig(), PRESETS.find((p) => p.id === "flutter")!);

function writeSpec(dir: string, folder: string, prd: string, checks: object[]): void {
  const at = join(dir, ".ai", "specs", folder);
  mkdirSync(at, { recursive: true });
  // the sections a project with screens requires of every PRD, so the spec is otherwise complete
  writeFileSync(join(at, "prd.md"), `${prd}\n## 6. UI & design\nNo UI change.\n\n## 7. API integration\nNo API calls.\n`);
  writeFileSync(join(at, "acceptance.json"), JSON.stringify({ feature: folder.split("-").slice(0, 2).join("-"), checks }, null, 2));
}

const flutterTest = (id: string, covers: string[], name: string) => ({
  id, name, covers, type: "cmd", cwd: "app", run: `flutter test test/ui/login_page_test.dart --plain-name "${name}"`,
  stdoutContains: ["All tests passed!"], expectExit: 0,
});

/** The repository before the new PRD: a username login with the demo / demo1234 stand-in, plus one criterion about something else. */
function usernameLogin(dir: string): void {
  writeSpec(dir, "FEAT-001-user-login", [
    "# FEAT-001: User Login", "", "Status: Accepted", "",
    "## 2. User stories & acceptance criteria",
    "- **AC-001** Given the demo user, when they sign in with username `demo` and password `demo1234`, then the home screen opens.",
    "- **AC-002** Given the demo user, when the password is wrong, then the screen shows `Invalid username or password`.",
    "- **AC-003** Given the project, when it is checked out, then its README exists.",
    "",
  ].join("\n"), [
    flutterTest("CHK-001", ["AC-001"], "AC-001 username login"),
    flutterTest("CHK-002", ["AC-002"], "AC-002 wrong password"),
    { id: "CHK-003", name: "README exists", covers: ["AC-003"], type: "file", path: "README.md" },
  ]);
}

/** The PRD the person brought: the same login screen, with an email. `overlaps` is the body of its Overlaps section. */
function emailLogin(dir: string, overlaps: string | null): void {
  writeSpec(dir, "FEAT-002-email-login", [
    "# FEAT-002: Email Login", "", "Status: Accepted", "",
    "## 2. User stories & acceptance criteria",
    "- **AC-001** Given a registered user, when they sign in with their email and password, then the home screen opens.",
    "",
    ...(overlaps === null ? [] : ["## Overlaps with existing features", overlaps, ""]),
    "## Assumptions & open questions", "None.", "",
  ].join("\n"), [flutterTest("CHK-001", ["AC-001"], "AC-001 email login")]);
}

const hasPython = spawnSync("python3", ["--version"]).error === undefined;
const it_ = hasPython ? it : it.skip;

describe("sdlc: a new spec that overlaps an existing feature", () => {
  it_("shows the drafting agent the features that already exist, and asks it to list overlaps", () => {
    withProject(flutter(), (dir, _py, sdlc) => {
      usernameLogin(dir);
      writeFileSync(join(dir, "login-prd.md"), "# Login\n\nA user signs in with an email and a password.\n");
      const r = sdlc("spec", "login-prd.md", "--dry-run", "--allow-dirty", "--agent", "cat");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("would create  : .ai/specs/FEAT-002-");
      const promptPath = r.out.match(/prompt\s+:\s+(\S+spec\.prompt\.md)/)![1];
      const prompt = readFileSync(join(dir, promptPath), "utf8");
      expect(prompt).toContain("## Features that already exist (read-only)");
      expect(prompt).toContain("`FEAT-001` User Login (`.ai/specs/FEAT-001-user-login/`), Status: Accepted");
      expect(prompt).toContain("username `demo` and password `demo1234`");
      expect(prompt).toContain("its checks use: app/test/ui/login_page_test.dart");
      expect(prompt).toContain("## Overlaps with existing features");
      expect(prompt).not.toContain("{{existingSpecs}}");
    });
  });

  it_("a draft must have the section, and must list an overlap the tool can see", () => {
    withProject(flutter(), (dir, py) => {
      usernameLogin(dir);
      const report = () => py(`(lambda s: {"section": m.overlap_section_problems(s), **{k: v for k, v in m.overlap_report(s, m.load_specs(m.load_config())).items() if k != "declared"}})(next(x for x in m.load_specs(m.load_config()) if x["feature"] == "FEAT-002"))`) as Record<string, string[]>;

      emailLogin(dir, null);
      expect(report().section[0]).toContain("no 'Overlaps with existing features' section");

      emailLogin(dir, "");
      expect(report().section[0]).toContain("section is empty");

      emailLogin(dir, "None.");
      let r = report();
      expect(r.section).toEqual([]);
      expect(r.undeclared).toHaveLength(1);
      expect(r.undeclared[0]).toContain("FEAT-002 and FEAT-001 AC-001, AC-002 overlap (both run app/test/ui/login_page_test.dart");

      emailLogin(dir, "- OVERLAP: FEAT-001 AC-001, AC-002: username login vs email login (AC-001 here)");
      r = report();
      expect(r.undeclared).toEqual([]);
      expect(r.malformed).toEqual([]);
      expect(r.unresolved).toEqual(["FEAT-001 AC-001, AC-002 (User Login) is still in force and collides with this spec"]);

      emailLogin(dir, "- OVERLAP: FEAT-009 AC-001: nothing\n- OVERLAP: FEAT-001 AC-007: nothing");
      r = report();
      expect(r.malformed.join("\n")).toContain("FEAT-009, which does not exist");
      expect(r.malformed.join("\n")).toContain("FEAT-001 AC-007, which FEAT-001 does not define");
    });
  });

  it_("implement waits for a person; supersede records the decision; the retired checks show as SKIP", () => {
    withProject(flutter(), (dir, py, sdlc) => {
      usernameLogin(dir);
      emailLogin(dir, "- OVERLAP: FEAT-001 AC-001, AC-002: username login vs email login");

      const blocked = sdlc("implement", "FEAT-002", "--agent", "cat", "--allow-dirty", "--dry-run");
      expect(blocked.status, blocked.out).toBe(2);
      expect(blocked.out).toContain("FEAT-002 overlaps a feature that is still in force");
      expect(blocked.out).toContain("sdlc supersede FEAT-xxx --by FEAT-002");
      expect(sdlc("overlaps").status).toBe(2);

      // wrong uses change nothing
      expect(sdlc("supersede", "FEAT-001", "--by", "FEAT-001").status).toBe(64);
      expect(sdlc("supersede", "FEAT-001", "--by", "FEAT-002", "--ac", "AC-009").status).toBe(64);
      expect(sdlc("supersede", "FEAT-404", "--by", "FEAT-002").status).toBe(64);

      const done = sdlc("supersede", "FEAT-001", "--by", "FEAT-002", "--ac", "AC-001,AC-002");
      expect(done.status, done.out).toBe(0);
      expect(done.out).toContain("these checks no longer run (shown as SKIP, never as a pass): CHK-001, CHK-002");
      const prd = readFileSync(join(dir, ".ai/specs/FEAT-001-user-login/prd.md"), "utf8");
      expect(prd).toContain("Status: Accepted\nSuperseded: AC-001, AC-002 by FEAT-002\n");
      expect(py(`next(s for s in m.load_specs(m.load_config()) if s["feature"] == "FEAT-001")["superseded"]`)).toEqual({ "AC-001": "FEAT-002", "AC-002": "FEAT-002" });
      expect(sdlc("supersede", "FEAT-001", "--by", "FEAT-002", "--ac", "AC-001").out).toContain("already superseded");

      const open = sdlc("overlaps", "FEAT-002");
      expect(open.status, open.out).toBe(0);
      expect(open.out).toContain("resolved: FEAT-001 AC-001, AC-002 superseded");

      // FEAT-001 is still verified, without the criteria a person retired (flutter is not needed: those checks do not run)
      const facts = sdlc("facts", "--feature", "FEAT-001", "--runtime", "none");
      expect(facts.status, facts.out).toBe(0);
      expect(facts.out).toContain("retired: every criterion it proves is superseded by FEAT-002");
      expect(facts.out).toMatch(/2 passed, 0 failed, 0 warnings, 2 skipped/); // traceability and CHK-003
    });
  });

  it_("an overlap marked compatible is settled without retiring anything", () => {
    withProject(flutter(), (dir, _py, sdlc) => {
      usernameLogin(dir);
      emailLogin(dir, "- OVERLAP: FEAT-001 AC-001, AC-002: compatible: the email login is a second option on the same screen");
      const r = sdlc("overlaps", "FEAT-002");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("resolved: FEAT-001 AC-001, AC-002 marked compatible");
    });
  });

  it_("superseding a whole feature keeps its old status on record and stops it being implemented", () => {
    withProject(flutter(), (dir, _py, sdlc) => {
      usernameLogin(dir);
      emailLogin(dir, "- OVERLAP: FEAT-001: the whole login");
      const r = sdlc("supersede", "user-login", "--by", "email-login");
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(join(dir, ".ai/specs/FEAT-001-user-login/prd.md"), "utf8")).toContain("Status: Superseded by FEAT-002 (was: Accepted)\n");
      expect(sdlc("overlaps").status).toBe(0);
      const again = sdlc("implement", "FEAT-001", "--agent", "cat", "--allow-dirty", "--dry-run");
      expect(again.status).toBe(2);
      expect(again.out).toContain("FEAT-001 is superseded by FEAT-002");
    });
  });

  it_("an API check finds the same request expecting a different result, and nothing else", () => {
    withProject(defaultConfig(), (dir, py) => {
      const login = (body: object, status: number) => ({
        id: "CHK-001", name: "login", covers: ["AC-001"], type: "http", target: "backend", method: "POST", path: "/api/v1/auth/login",
        body, expect: { status },
      });
      const prd = (id: string) => `# ${id}: Login\n\nStatus: Accepted\n\n- **AC-001** Given a user, when they log in, then something.\n\n## Overlaps with existing features\nNone.\n`;
      writeSpec(dir, "FEAT-001-login", prd("FEAT-001"), [login({ username: "demo", password: "demo1234" }, 200)]);
      const undeclared = () => py(`m.overlap_report(next(s for s in m.load_specs(m.load_config()) if s["feature"] == "FEAT-002"), m.load_specs(m.load_config()))["undeclared"]`) as string[];

      writeSpec(dir, "FEAT-002-login", prd("FEAT-002"), [login({ username: "demo", password: "demo1234" }, 401)]);
      expect(undeclared()[0]).toContain("POST /api/v1/auth/login with the same request expects different results");

      writeSpec(dir, "FEAT-002-login", prd("FEAT-002"), [login({ email: "demo@example.com", password: "x" }, 401)]);
      expect(undeclared()).toEqual([]);

      writeSpec(dir, "FEAT-002-login", prd("FEAT-002"), [login({ username: "demo", password: "demo1234" }, 200)]);
      expect(undeclared(), "the same request with the same result is not a conflict").toEqual([]);
    });
  });
});
