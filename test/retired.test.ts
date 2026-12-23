import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerKeepGoing from "../src/index";

type Handler = (event: unknown, ctx: unknown) => unknown;

describe("retirement notice", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "kg-test-"));
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    delete process.env.PI_CODING_AGENT_DIR;
    rmSync(agentDir, { recursive: true, force: true });
  });

  async function start(reason: string, hasUI = true): Promise<string[]> {
    const handlers = new Map<string, Handler>();
    const notices: string[] = [];
    registerKeepGoing({
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerCommand: () => {},
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: agentDir,
      hasUI,
      mode: hasUI ? "tui" : "print",
      isProjectTrusted: () => false,
      sessionManager: { getSessionId: () => "s", getBranch: () => [] },
      ui: { setWidget: () => {}, notify: (message: string) => notices.push(message) },
    };
    await handlers.get("session_start")!({ type: "session_start", reason }, ctx);
    await handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
    return notices;
  }

  it("names pi-seat and both commands when Pi starts", async () => {
    const notices = await start("startup");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("pi install npm:pi-seat");
    expect(notices[0]).toContain("pi remove npm:pi-keep-going");
  });

  it("does not repeat for later sessions, and stays silent without a UI", async () => {
    expect(await start("new")).toEqual([]);
    expect(await start("reload")).toEqual([]);
    expect(await start("startup", false)).toEqual([]);
  });
});
