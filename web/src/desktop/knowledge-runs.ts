/** 只在工作区内存中保存。运行期间能缩小范围，不能换库或重新取得已撤销的授权。 */
export type Focus = {key:string;etag:string;revision:string;index:number;text:string};
type Selection = { id: string; folders: string[]; exclude: string[]; access: string };
type Grant = { id: string; scope: string };

export class KnowledgeRuns {
  private selected = new Map<string, Grant>();
  private runs = new Map<string, { grants:Grant[]; focus?:Focus[] }>();

  update(bases: Selection[]) {
    const next = new Map<string, Grant>();
    for (const { id, folders, exclude, access } of bases) {
      if (access === "off") continue;
      const scope = JSON.stringify([folders, exclude, access]), old = this.selected.get(id);
      // 轮询刷新列表时复用授权。撤销再选同名、同编号的库也会得到新的对象。
      next.set(id, old?.scope === scope ? old : { id, scope });
    }
    this.selected = next;
    // 选段只属于发送它的知识库；撤销、锁定或换库时同时释放片段文字。
    for (const [id,run] of this.runs) {
      const remaining=run.grants.filter(g=>next.get(g.id)===g);
      if (!remaining.length || run.focus?.length && remaining.length!==run.grants.length) this.runs.delete(id);
    }
  }

  /** 点击发送时取快照，拿到服务端的运行编号再绑定。补充要求不能覆盖原运行。 */
  capture(focus?:Focus[]) {
    const snapshot = [...this.selected.values()];
    return (runId: string) => {
      if (!runId || !snapshot.length || this.runs.has(runId)) return;
      this.runs.set(runId, {grants:snapshot,focus});
      if (this.runs.size > 128) this.runs.delete(this.runs.keys().next().value!);
    };
  }

  forRun(runId?: string) {
    const run = runId ? this.runs.get(runId) : undefined;
    const allowed = run?.grants.filter(g=>this.selected.get(g.id)===g);
    if (!allowed?.length) throw new Error("本次消息的知识库授权已失效，请重新选用并发送消息");
    return {
      focus:run?.focus, ids: allowed.map(g => g.id), scopes: allowed.map(g => g.scope),
      check: () => {
        if (allowed.some(g => this.selected.get(g.id) !== g)) throw new Error("本次消息的知识库授权已撤销");
      },
    };
  }
}
