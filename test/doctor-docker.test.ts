import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkInstance, dockerFailure } from "../internal/doctor.ts";
import { makePaths } from "../internal/paths.ts";

// `command -v docker` passes while the socket answers EACCES, and every waking in between
// records start-failed: the check has to ask the daemon, not look for the binary.

function withDocker(body: string, fn: () => void): void {
  const dir = mkdtempSync(join(tmpdir(), "geng-docker-"));
  const old = process.env.PATH;
  try {
    const bin = join(dir, "docker");
    writeFileSync(bin, body);
    chmodSync(bin, 0o755);
    process.env.PATH = `${dir}:${old ?? ""}`;
    fn();
  } finally {
    if (old === undefined) delete process.env.PATH;
    else process.env.PATH = old;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a refused socket is the failure, not the absence of the command", () => {
  withDocker("#!/bin/sh\nexit 0\n", () => assert.equal(dockerFailure(), null, "守护进程答了还说它坏"));
  withDocker("#!/bin/sh\nexit 23\n", () => assert.notEqual(dockerFailure(), null, "退出码非 0 却当成能跑"));
  withDocker(
    "#!/bin/sh\necho 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock' >&2\nexit 1\n",
    () => assert.match(String(dockerFailure()), /permission denied/),
  );

  // 没有 docker 的那条要和"有 docker 但连不上"分开：两条以前都是绿的，理由不同
  const old = process.env.PATH;
  const empty = mkdtempSync(join(tmpdir(), "geng-nodocker-"));
  try {
    process.env.PATH = empty;
    assert.equal(dockerFailure(), "没装 docker");
  } finally {
    if (old === undefined) delete process.env.PATH;
    else process.env.PATH = old;
    rmSync(empty, { recursive: true, force: true });
  }
});

test("the doctor line carries the daemon's reason, and is not ok", () => {
  const root = mkdtempSync(join(tmpdir(), "geng-dockerline-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(makePaths(root, "alice").data, { recursive: true });
    withDocker(
      "#!/bin/sh\necho 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock' >&2\nexit 1\n",
      () => {
        const line = checkInstance(root, "alice", false).find((c) => c.name === "docker");
        assert.ok(line, "没有 docker 这一行");
        assert.equal(line?.ok, false, "socket 连不上还报 ok");
        assert.match(String(line?.detail), /permission denied/);
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
