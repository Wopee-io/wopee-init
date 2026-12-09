import { existsSync } from "node:fs";
import { join } from "node:path";

export const SERVER_NAME = "wopee";
export const MCP_COMMAND = "npx";
// `@latest`, because a bare `npx -y wopee-mcp` keeps reusing whatever version npx cached first,
// and wopee-mcp reads the env file only since 1.35.0.
export const MCP_ARGS: readonly string[] = ["-y", "wopee-mcp@latest"];
/** What init 1.1.0 and older wrote. Such an entry is ours, so a re-run upgrades it. */
export const LEGACY_MCP_ARGS: readonly string[] = ["-y", "wopee-mcp"];

export type AgentId =
  "claude-code" | "cursor" | "vscode" | "opencode" | "codex";

export interface AgentContext {
  /** The repository root (or the current folder outside git). */
  root: string;
  home: string;
  /** The env file name the credentials go to, relative to the root. */
  envFile: string;
}

interface AgentBase {
  id: AgentId;
  name: string;
  /** Codex loads project config only in trusted projects, so its entry lives in the user config. */
  scope: "project" | "user";
  file: (ctx: AgentContext) => string;
  detect: (ctx: AgentContext) => boolean;
  restartHint: string;
}

export interface JsonAgent extends AgentBase {
  format: "json";
  /** Path of the server entry in the file, e.g. `["mcpServers", "wopee"]`. */
  jsonPath: string[];
  /** The server entry; `args` defaults to MCP_ARGS (LEGACY_MCP_ARGS gives the old entry). */
  entry: (
    ctx: AgentContext,
    args?: readonly string[],
  ) => Record<string, unknown>;
  /**
   * The key-free entry for the instance's remote MCP server, for agents tested against it. The
   * agent signs in through the browser, so nothing secret is in the file.
   */
  remoteEntry?: (url: string) => Record<string, unknown>;
  remoteRestartHint?: string;
  /** Entries an older init wrote here, so a re-run upgrades them without asking. */
  olderEntries?: (ctx: AgentContext) => Record<string, unknown>[];
  /** A file this agent used to be set up in. It is left as it is; a run only mentions it. */
  oldFile?: (ctx: AgentContext) => string;
}

export interface TomlAgent extends AgentBase {
  format: "toml";
}

export type AgentTarget = JsonAgent | TomlAgent;

const anyExists = (root: string, names: string[]) =>
  names.some((n) => existsSync(join(root, n)));

// The command that starts the local server. Claude Code on native Windows cannot start `npx`
// directly; it needs the `cmd /c` wrapper.
const npxCommand = (
  platform: NodeJS.Platform = process.platform,
  args: readonly string[] = MCP_ARGS,
) =>
  platform === "win32"
    ? { command: "cmd", args: ["/c", MCP_COMMAND, ...args] }
    : { command: MCP_COMMAND, args: [...args] };

/** The variables the `.mcp.json` entry hands on when they are set. */
export const MCP_ENV_NAMES = [
  "WOPEE_API_KEY",
  "WOPEE_PROJECT_UUID",
  "WOPEE_API_URL",
] as const;

/**
 * The key-free `wopee` entry in `.mcp.json`, which Claude Code and GitHub Copilot (VS Code and
 * Copilot CLI) both read, so one entry serves both. The `env` block only names variables, with an
 * empty default: Copilot passes an unset `${WOPEE_API_KEY}` on as that literal text, which wopee-mcp
 * would send as the key, while `${WOPEE_API_KEY:-}` arrives empty, which wopee-mcp treats as unset.
 * It then reads the env file this command writes, from the workspace folder the client starts it
 * in. A variable set in the environment still wins.
 */
export const mcpJsonEntry = (
  platform: NodeJS.Platform = process.platform,
  args: readonly string[] = MCP_ARGS,
) => ({
  type: "stdio",
  ...npxCommand(platform, args),
  env: Object.fromEntries(MCP_ENV_NAMES.map((n) => [n, `\${${n}:-}`])),
  tools: ["*"],
});

/**
 * The key-free entry for the instance's remote MCP server in `.mcp.json`. No `tools` here: Claude
 * Code skips an http entry that has it.
 */
export const mcpJsonRemoteEntry = (url: string) => ({ type: "http", url });

/** What init 1.4.1 and older wrote to `.mcp.json` for Claude Code: ours, so a re-run upgrades it. */
const olderMcpJsonEntries = () => [
  npxCommand(process.platform, MCP_ARGS),
  npxCommand(process.platform, LEGACY_MCP_ARGS),
];

const npxEntry = (args: readonly string[] = MCP_ARGS) => ({
  command: MCP_COMMAND,
  args: [...args],
});

export const AGENTS: readonly AgentTarget[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    scope: "project",
    format: "json",
    file: ({ root }) => join(root, ".mcp.json"),
    detect: ({ root }) =>
      anyExists(root, [".claude", "CLAUDE.md", ".mcp.json"]),
    jsonPath: ["mcpServers", SERVER_NAME],
    entry: (_ctx, args) => mcpJsonEntry(process.platform, args),
    olderEntries: () => olderMcpJsonEntries(),
    restartHint:
      "quit Claude Code, start `claude` again in this folder and choose “Use this MCP server”",
    remoteEntry: mcpJsonRemoteEntry,
    remoteRestartHint:
      "quit Claude Code, start `claude` again in this folder and choose “Use this MCP server”, then run `/mcp`, choose `wopee` and Authenticate; in the browser, choose Read only or Read and write (needed to run tests) and pick the same project",
  },
  {
    id: "cursor",
    name: "Cursor",
    scope: "project",
    format: "json",
    file: ({ root }) => join(root, ".cursor", "mcp.json"),
    detect: ({ root }) => anyExists(root, [".cursor", ".cursorrules"]),
    jsonPath: ["mcpServers", SERVER_NAME],
    entry: ({ envFile }, args) => ({
      ...npxEntry(args),
      envFile: `\${workspaceFolder}/${envFile}`,
    }),
    restartHint:
      "open Cursor Settings › MCP and switch on `wopee` (project servers start disabled)",
  },
  {
    // Copilot chats in VS Code read `.mcp.json` in the workspace root, the same file and entry as
    // Claude Code. `.vscode/mcp.json` is the format of VS Code's deprecated Local harness.
    id: "vscode",
    name: "VS Code",
    scope: "project",
    format: "json",
    file: ({ root }) => join(root, ".mcp.json"),
    oldFile: ({ root }) => join(root, ".vscode", "mcp.json"),
    detect: ({ root }) => anyExists(root, [".vscode"]),
    jsonPath: ["mcpServers", SERVER_NAME],
    entry: (_ctx, args) => mcpJsonEntry(process.platform, args),
    olderEntries: () => olderMcpJsonEntries(),
    restartHint:
      "in VS Code, trust the workspace if asked, run “Chat: Open Customizations”, select MCP Servers and check that `wopee` is on; then use it in a Copilot chat",
    remoteRestartHint:
      "in VS Code, run “Chat: Open Customizations”, select MCP Servers, open the … menu next to `wopee` and choose Authenticate; in the browser, choose Read only or Read and write (needed to run tests) and pick the same project",
  },
  {
    id: "opencode",
    name: "OpenCode",
    scope: "project",
    format: "json",
    file: ({ root }) =>
      join(
        root,
        existsSync(join(root, "opencode.jsonc"))
          ? "opencode.jsonc"
          : "opencode.json",
      ),
    detect: ({ root }) =>
      anyExists(root, ["opencode.json", "opencode.jsonc", ".opencode"]),
    jsonPath: ["mcp", SERVER_NAME],
    entry: (_ctx, args = MCP_ARGS) => ({
      type: "local",
      command: [MCP_COMMAND, ...args],
      enabled: true,
    }),
    restartHint: "restart opencode in this folder",
  },
  {
    id: "codex",
    name: "Codex",
    scope: "user",
    format: "toml",
    file: ({ home }) => join(home, ".codex", "config.toml"),
    detect: ({ home }) => existsSync(join(home, ".codex")),
    restartHint: "restart Codex from this folder",
  },
];

export function agentById(id: string): AgentTarget | undefined {
  return AGENTS.find((a) => a.id === id);
}
