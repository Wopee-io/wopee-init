// Run with: node --test src/run.test.ts
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mcpJsonEntry } from "./agents/table.ts";
import type { AgentId } from "./agents/table.ts";
import { InitError } from "./errors.ts";
import { clearSecrets, redact } from "./redact.ts";
import { run } from "./run.ts";
import type { RunOptions, Ui } from "./run.ts";

const UUID = "1f2113a9-0000-4000-8000-000000000001";
const GOOD_KEY = "good-key-0123456789abcdef";
const WRONG_KEY = "wrong-key-0123456789abcdef";

let base: string;
let repo: string;
let home: string;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "wopee-init-"));
  repo = join(base, "repo");
  home = join(base, "home");
  mkdirSync(repo);
  mkdirSync(join(home, ".codex"), { recursive: true });
  git("init", "-q");
  mkdirSync(join(repo, ".claude"));
  mkdirSync(join(repo, ".vscode"));
  clearSecrets();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  clearSecrets();
});

// The api: only GOOD_KEY for UUID passes.
const fakeApi: typeof fetch = async (_url, init) => {
  const headers = init?.headers as Record<string, string>;
  const { variables } = JSON.parse(String(init?.body));
  if (headers.api_key === GOOD_KEY && variables.projectUuid === UUID) {
    return new Response(
      JSON.stringify({ data: { fetchAnalysisSuites: [{ uuid: "s1" }] } }),
    );
  }
  return new Response(
    JSON.stringify({ errors: [{ message: "Not Authorised!" }] }),
  );
};

interface FakeUi extends Ui {
  output: string[];
  opened: string[];
}

function fakeUi(answers: {
  uuid?: string;
  key?: string;
  agents?: AgentId[];
  confirm?: (message: string) => boolean;
}): FakeUi {
  const output: string[] = [];
  const opened: string[] = [];
  // Everything the real UI prints goes through redact(); the test checks the raw text too.
  const say = (message: string) => output.push(message);
  return {
    output,
    opened,
    info: say,
    warn: say,
    success: say,
    link: say,
    openUrl: (url) => opened.push(url),
    askText: async ({ initialValue, validate }) => {
      const value = answers.uuid ?? initialValue ?? "";
      assert.equal(validate(value), undefined);
      return value;
    },
    askSecret: async ({ validate }) => {
      const value = answers.key ?? GOOD_KEY;
      assert.equal(validate(value), undefined);
      return value;
    },
    confirm: async (message, initial) => answers.confirm?.(message) ?? initial,
    selectAgents: async (_options, initial) => answers.agents ?? initial,
    withSpinner: async (message, task) => {
      say(message);
      return task();
    },
  };
}

const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  cwd: repo,
  home,
  env: {},
  version: "test",
  open: true,
  fetchImpl: fakeApi,
  ...extra,
});

const read = (path: string) => readFileSync(path, "utf8");

/** The Claude Code entry init 1.4.1 and older wrote: `cmd /c` on native Windows. */
const olderEntry = (args: string[]) =>
  process.platform === "win32"
    ? { command: "cmd", args: ["/c", "npx", ...args] }
    : { command: "npx", args };

/** Every file under the temp dir, except the env file and .git, as text. */
function otherFiles(dir = base): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.name === ".git" || entry.name === ".env") return [];
    return entry.isDirectory() ? otherFiles(path) : [read(path)];
  });
}

test("fresh repo: opens the start page, writes a git-ignored .env and key-free MCP entries", async () => {
  const ui = fakeUi({ uuid: UUID });
  const result = await run(options(), ui);

  assert.deepEqual(ui.opened, ["https://cmd.wopee.io/"]);
  assert.equal(result.analyses, 1);
  assert.equal(
    read(join(repo, ".env")),
    `WOPEE_API_KEY=${GOOD_KEY}\nWOPEE_PROJECT_UUID=${UUID}\n`,
  );
  assert.equal(git("check-ignore", ".env"), ".env");
  if (process.platform !== "win32")
    assert.equal(statSync(join(repo, ".env")).mode & 0o777, 0o600);

  // Claude Code and VS Code are both detected: one entry in .mcp.json serves both.
  assert.deepEqual(JSON.parse(read(join(repo, ".mcp.json"))), {
    mcpServers: { wopee: mcpJsonEntry() },
  });
  assert.deepEqual(
    result.agents.map((a) => a.id),
    ["claude-code", "vscode", "codex"],
  );
  assert.equal(existsSync(join(repo, ".vscode", "mcp.json")), false);
  assert.match(
    read(join(home, ".codex", "config.toml")),
    /^\[mcp_servers\.wopee\]\ncommand = "npx"/,
  );
  assert.equal(
    existsSync(join(repo, ".cursor")),
    false,
    "Cursor was not detected",
  );

  // The key is only in .env: not in any MCP config, .gitignore or output.
  for (const text of [...otherFiles(), ...ui.output])
    assert.doesNotMatch(text, new RegExp(GOOD_KEY));
  assert.doesNotMatch(git("status", "--porcelain"), /\.env\b(?!\.)/);
});

test("--env-only writes the git-ignored .env and no MCP config", async () => {
  // Claude Code is detected, so without --env-only it would get a .mcp.json.
  writeFileSync(join(repo, "CLAUDE.md"), "# repo\n");
  const ui = fakeUi({ uuid: UUID });
  const result = await run(options({ envOnly: true }), ui);

  assert.equal(
    read(join(repo, ".env")),
    `WOPEE_API_KEY=${GOOD_KEY}\nWOPEE_PROJECT_UUID=${UUID}\n`,
  );
  assert.equal(git("check-ignore", ".env"), ".env");
  assert.equal(existsSync(join(repo, ".mcp.json")), false);
  assert.equal(existsSync(join(home, ".codex", "config.toml")), false);
  assert.deepEqual(result.agents, []);
  assert.deepEqual(result.files.sort(), [".env", ".gitignore"]);
  assert.ok(ui.output.some((m) => /Then ask your agent/.test(m)));
  assert.ok(!ui.output.some((m) => /No agent configured/.test(m)));
});

test("--env-only cannot be combined with --agent, --all or --print", () => {
  for (const flag of [["--agent", "cursor"], ["--all"], ["--print"]]) {
    let status = 0;
    let stderr = "";
    try {
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, "index.ts"), "--env-only", ...flag],
        { cwd: repo, env: { ...process.env, CI: "true" }, stdio: "pipe" },
      );
    } catch (error) {
      const e = error as { status: number; stderr: Buffer; stdout: Buffer };
      status = e.status;
      stderr = `${e.stderr}${e.stdout}`;
    }
    assert.equal(status, 2, flag.join(" "));
    assert.match(
      stderr,
      new RegExp(`--env-only and ${flag[0]} cannot be used together`),
    );
  }
});

test("re-running with the same values changes nothing", async () => {
  await run(options(), fakeUi({ uuid: UUID }));
  const before = otherFiles().concat(read(join(repo, ".env")));

  const ui = fakeUi({});
  const result = await run(options(), ui);
  assert.deepEqual(result.written, []);
  assert.deepEqual(ui.opened, [
    `https://cmd.wopee.io/tests?projectId=${UUID}&settings=api_keys`,
  ]);
  assert.ok(ui.output.includes("Already set up: nothing changed."));
  assert.deepEqual(otherFiles().concat(read(join(repo, ".env"))), before);
});

test("a wrong key fails the smoke test and writes nothing", async () => {
  const ui = fakeUi({ uuid: UUID, key: WRONG_KEY });
  await assert.rejects(
    run(options(), ui),
    (e) => e instanceof InitError && e.code === "invalid_credentials",
  );
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(existsSync(join(home, ".codex", "config.toml")), false);
  for (const text of ui.output)
    assert.doesNotMatch(text, new RegExp(WRONG_KEY));
});

test("other MCP servers and .env lines are kept", async () => {
  writeFileSync(
    join(repo, ".mcp.json"),
    '{\n  "mcpServers": {\n    "github": { "command": "gh" }\n  }\n}\n',
  );
  writeFileSync(join(repo, ".env"), "DATABASE_URL=postgres://x\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.env\n");

  const result = await run(
    options(),
    fakeUi({ uuid: UUID, agents: ["claude-code"] }),
  );
  assert.deepEqual(JSON.parse(read(join(repo, ".mcp.json"))).mcpServers, {
    github: { command: "gh" },
    wopee: mcpJsonEntry(),
  });
  assert.equal(
    read(join(repo, ".env")),
    `DATABASE_URL=postgres://x\nWOPEE_API_KEY=${GOOD_KEY}\nWOPEE_PROJECT_UUID=${UUID}\n`,
  );
  assert.equal(
    read(join(repo, ".gitignore")),
    "node_modules\n.env\n",
    "already ignored",
  );
  assert.equal(result.written.length, 2);
});

test("a tracked .env is refused before anything is written", async () => {
  writeFileSync(join(repo, ".env"), "PORT=3000\n");
  git("add", ".env");
  await assert.rejects(
    run(options(), fakeUi({ uuid: UUID })),
    (e) => e instanceof InitError && e.code === "unsafe_env_file",
  );
  assert.equal(read(join(repo, ".env")), "PORT=3000\n");
  assert.equal(existsSync(join(repo, ".mcp.json")), false);
});

test("a .gitignore that re-includes .env gets the rule appended after it", async () => {
  writeFileSync(join(repo, ".gitignore"), "node_modules\n!.env\n");
  await run(options(), fakeUi({ uuid: UUID, agents: [] }));
  assert.equal(git("check-ignore", ".env"), ".env");
  assert.equal(
    read(join(repo, ".gitignore")),
    "node_modules\n!.env\n\n# Wopee.io credentials\n.env\n",
  );
});

test("a different existing value is replaced only after a yes", async () => {
  const other = "2f2113a9-0000-4000-8000-000000000002";
  writeFileSync(join(repo, ".env"), `WOPEE_PROJECT_UUID=${other}\n`);
  writeFileSync(join(repo, ".gitignore"), ".env\n");

  await assert.rejects(
    run(
      options(),
      fakeUi({
        uuid: UUID,
        confirm: (m) => !/already has a different/.test(m),
      }),
    ),
    (e) => e instanceof InitError && e.code === "conflict",
  );
  assert.equal(read(join(repo, ".env")), `WOPEE_PROJECT_UUID=${other}\n`);

  await run(options(), fakeUi({ uuid: UUID, agents: [], confirm: () => true }));
  assert.match(
    read(join(repo, ".env")),
    new RegExp(`WOPEE_PROJECT_UUID=${UUID}`),
  );
});

test("dev instance: deep link on cmd.dev and WOPEE_API_URL in .env; .env.local preferred", async () => {
  writeFileSync(join(repo, ".env.local"), "");
  writeFileSync(join(repo, ".gitignore"), ".env*\n");
  const ui = fakeUi({ agents: ["vscode"] });
  await run(
    options({ apiUrl: "https://api.dev.wopee.io/", project: UUID }),
    ui,
  );

  assert.deepEqual(ui.opened, [
    `https://cmd.dev.wopee.io/tests?projectId=${UUID}&settings=api_keys`,
  ]);
  assert.equal(
    read(join(repo, ".env.local")),
    `WOPEE_API_KEY=${GOOD_KEY}\nWOPEE_PROJECT_UUID=${UUID}\nWOPEE_API_URL=https://api.dev.wopee.io\n`,
  );
  assert.equal(existsSync(join(repo, ".env")), false);
  // wopee-mcp reads .env.local itself; the entry is the same as with .env.
  assert.deepEqual(
    JSON.parse(read(join(repo, ".mcp.json"))).mcpServers.wopee,
    mcpJsonEntry(),
  );
  assert.equal(existsSync(join(repo, ".vscode", "mcp.json")), false);
});

test("an existing wopee entry with env references is kept unless the user says yes", async () => {
  const old = {
    command: "npx",
    args: ["-y", "wopee-mcp@latest"],
    env: { WOPEE_API_KEY: "${WOPEE_API_KEY}" },
  };
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({ mcpServers: { wopee: old } }),
  );
  const ui = fakeUi({
    uuid: UUID,
    agents: ["claude-code"],
    confirm: (m) => !/Replace it with/.test(m),
  });
  await run(options(), ui);
  assert.deepEqual(
    JSON.parse(read(join(repo, ".mcp.json"))).mcpServers.wopee,
    old,
  );
});

test("the bare wopee-mcp entry an older init wrote is upgraded without asking", async () => {
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        wopee: olderEntry(["-y", "wopee-mcp"]),
      },
    }),
  );
  const asked: string[] = [];
  const ui = fakeUi({
    uuid: UUID,
    agents: ["claude-code"],
    confirm: (m) => {
      asked.push(m);
      return true;
    },
  });
  await run(options(), ui);
  assert.deepEqual(
    JSON.parse(read(join(repo, ".mcp.json"))).mcpServers.wopee,
    mcpJsonEntry(),
  );
  assert.ok(!asked.some((m) => /Replace it with/.test(m)));
});

test("agent mode upgrades the bare wopee-mcp entry instead of skipping it", async () => {
  writeFileSync(
    join(repo, ".env"),
    `WOPEE_API_KEY=${GOOD_KEY}\nWOPEE_PROJECT_UUID=${UUID}\n`,
  );
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        wopee: olderEntry(["-y", "wopee-mcp"]),
      },
    }),
  );
  const result = await run(
    options({ interaction: "agent", agents: ["claude-code"] }),
    fakeUi({}),
  );
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(
    JSON.parse(read(join(repo, ".mcp.json"))).mcpServers.wopee,
    mcpJsonEntry(),
  );
});

test("VS Code: the entry goes into an existing .mcp.json, next to the other servers", async () => {
  const text =
    '{\n  // team servers\n  "mcpServers": {\n    "github": { "command": "gh" }\n  }\n}\n';
  writeFileSync(join(repo, ".mcp.json"), text);
  const ui = fakeUi({ uuid: UUID, agents: ["vscode"] });
  const result = await run(options(), ui);

  const written = read(join(repo, ".mcp.json"));
  assert.match(written, /\/\/ team servers/);
  assert.deepEqual(JSON.parse(written.replace(/\/\/.*\n/, "")).mcpServers, {
    github: { command: "gh" },
    wopee: mcpJsonEntry(),
  });
  assert.equal(existsSync(join(repo, ".vscode", "mcp.json")), false);
  assert.deepEqual(
    result.agents.map((a) => [a.id, a.mcp]),
    [["vscode", "stdio"]],
  );
  assert.ok(
    ui.output.some((m) => /^VS Code: .*Chat: Open Customizations/.test(m)),
  );
  assert.doesNotMatch(written, new RegExp(GOOD_KEY));
});

test("VS Code: an old .vscode/mcp.json is left as it is, with a one-line note", async () => {
  const old = `{\n  "servers": {\n    "wopee": { "type": "stdio", "command": "npx", "args": ["-y", "wopee-mcp@latest"], "envFile": "\${workspaceFolder}/.env" },\n    "other": { "command": "x" }\n  }\n}\n`;
  writeFileSync(join(repo, ".vscode", "mcp.json"), old);
  const ui = fakeUi({ uuid: UUID, agents: ["vscode"] });
  await run(options(), ui);

  assert.equal(read(join(repo, ".vscode", "mcp.json")), old);
  assert.deepEqual(
    JSON.parse(read(join(repo, ".mcp.json"))).mcpServers.wopee,
    mcpJsonEntry(),
  );
  const notes = ui.output.filter((m) => m.includes(".vscode/mcp.json"));
  assert.equal(notes.length, 1);
  assert.match(notes[0], /old format/);
  assert.doesNotMatch(notes[0], /\n/);

  // Without a wopee server in it, the old file is not mentioned.
  writeFileSync(join(repo, ".vscode", "mcp.json"), '{"servers":{}}');
  const quiet = fakeUi({ agents: ["vscode"] });
  await run(options(), quiet);
  assert.ok(!quiet.output.some((m) => m.includes(".vscode/mcp.json")));
});

test("VS Code after Claude Code: the 1.4 entry is upgraded once, never duplicated", async () => {
  writeFileSync(
    join(repo, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        wopee: olderEntry(["-y", "wopee-mcp@latest"]),
      },
    }),
  );
  const asked: string[] = [];
  const ui = fakeUi({
    uuid: UUID,
    agents: ["claude-code", "vscode"],
    confirm: (m) => {
      asked.push(m);
      return true;
    },
  });
  const result = await run(options(), ui);
  assert.ok(!asked.some((m) => /Replace it with/.test(m)));
  const written = read(join(repo, ".mcp.json"));
  assert.equal(written.match(/"wopee"/g)?.length, 1);
  assert.deepEqual(JSON.parse(written).mcpServers.wopee, mcpJsonEntry());
  assert.equal(
    result.written.filter((p) => p.endsWith(".mcp.json")).length,
    1,
    "one write for both agents",
  );
  assert.ok(
    ui.output.some((m) =>
      /\.mcp\.json \(Claude Code and VS Code MCP server\)/.test(m),
    ),
  );
});

test("redaction covers the key the user typed", async () => {
  const ui = fakeUi({ uuid: UUID });
  await run(options(), ui);
  assert.equal(redact(`x ${GOOD_KEY} y`), "x ******** y");
});
