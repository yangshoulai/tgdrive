// 中断测试的子进程：做一次同步，走到第 n 步时强制结束自己（SIGKILL，不会执行任何清理）。
import fs from "node:fs";
import path from "node:path";
import { SyncEngine } from "../../dist/sync/engine.js";

const { url, local, db, trash, kill, mode } = JSON.parse(process.argv[2]);
let count = 0;
const engine = new SyncEngine({ id: "pair", local, remote: "work/", mode, db, quiet: () => 0, backoff: () => 0, parallel: 1,
  upstream: (route, init) => fetch(url + route, { ...init, duplex: "half" }),
  trash: async file => { fs.mkdirSync(trash, { recursive: true }); fs.renameSync(file, path.join(trash, `${process.pid}-${count}-${path.basename(file)}`)); },
  step: () => { if (++count === kill) process.kill(process.pid, "SIGKILL"); } });
const outcome = await engine.sync();
engine.close();
process.stdout.write(JSON.stringify({ count, status: outcome.status, pause: outcome.pause }));
