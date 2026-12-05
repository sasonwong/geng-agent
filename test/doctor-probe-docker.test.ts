import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runDoctorWithProbe } from "../internal/doctor.ts";

// A daemon that refuses used to cost five red lines and no reason: `docker run` exited
// non-zero, its stderr went nowhere, and every probe check failed with "探针没数出来".
// The only thing said was that the probe had not counted anything.

test("守护进程拒了 —— 一行红，带它的原话，不是五行猜", async () => {
  const root = mkdtempSync(join(tmpdir(), "geng-probe-docker-"));
  const oldPath = process.env.PATH;
  try {
    execFileSync("git", ["init", "-q", root]);
    const bin = join(root, "bin");
    const data = join(root, "data", "t");
    for (const d of [bin, data, join(root, "image", "extensions")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(data, "policy.json"), JSON.stringify({ runner: "docker" }));
    const why = "Cannot connect to the Docker daemon at unix:///var/run/docker.sock";
    writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "${why}" >&2\nexit 1\n`);
    chmodSync(join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}:${oldPath ?? ""}`;

    const lines: string[] = [];
    const orig = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((a) => String(a)).join(" "));
    };
    try {
      await runDoctorWithProbe({ root, instance: "t", fix: false, probe: true, restoreTest: false });
    } finally {
      console.log = orig;
    }

    const probeLines = lines.filter((l) => l.includes("容器探针"));
    assert.equal(probeLines.length, 1, `容器探针该只有一行，实际 ${probeLines.length}：${lines.join(" | ")}`);
    assert.match(probeLines[0] ?? "", /^FAIL/);
    assert.match(probeLines[0] ?? "", /Cannot connect to the Docker daemon/);
    assert.equal(lines.some((l) => l.includes("工具挂载")), false, "docker 都没起来，工具挂载无从比起，不该报");
    assert.equal(lines.some((l) => l.includes("只有代理能出去")), false, "没跑探针就别判代理");
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
