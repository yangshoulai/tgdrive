/**
 * 桌面端的「压缩与解压」页：与传输页同一套任务表（task-table.tsx）。
 * 任务数据、私密队列、取消确认、详情与重新发起沿用网页端的 useArchiveTasks，这里只换成桌面的列表。
 */
import { useEffect, useState } from "react";
import * as api from "../api";
import { archiveJobActive } from "../user/archive-job-tracking";


/** 侧栏「压缩与解压」的数字：普通队列里进行中（排队或运行）的任务数。有任务时每 5 秒、没有时每 30 秒读取一次，revision 变化时立即读取。 */
export function useArchiveActivity(revision: number) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let timer: number | undefined, pending: AbortController | undefined;
    const stop = () => {
      window.clearTimeout(timer);
      pending?.abort();
      pending = undefined;
    };
    const read = async () => {
      if (document.hidden) { stop(); return; }
      // 慢请求期间的多次聚焦共用这一次读取，避免产生多条独立轮询。
      if (pending) return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      pending = controller;
      let delay = 30000;
      try {
        const { jobs } = await api.listArchiveJobs(false, controller.signal);
        if (controller.signal.aborted) return;
        const active = jobs.filter(archiveJobActive).length;
        setCount(active);
        if (active) delay = 5000;
      } catch { /* 读取失败时保留上次的数字 */ }
      if (controller.signal.aborted) return;
      pending = undefined;
      timer = window.setTimeout(read, delay);
    };
    void read();
    window.addEventListener("focus", read);
    document.addEventListener("visibilitychange", read);
    return () => {
      stop();
      window.removeEventListener("focus", read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [revision]);
  return count;
}
