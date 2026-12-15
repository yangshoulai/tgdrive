/** 与诊断快照口径一致，统计 Electron 各进程的工作集。工作线程已计入宿主进程。 */
export function resourceUsage(processes: { cpu: { percentCPUUsage: number }; memory: { workingSetSize: number } }[]) {
  let cpu = 0, kib = 0;
  for (const process of processes) {
    const value = process.cpu.percentCPUUsage;
    if (Number.isFinite(value) && value > 0) cpu += value;
    const size = process.memory.workingSetSize;
    if (Number.isFinite(size) && size > 0) kib += size;
  }
  return { cpu: Math.round(cpu * 10) / 10, memoryBytes: kib * 1024 };
}
