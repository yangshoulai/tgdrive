// 由 scripts/build-magnet.mjs 生成，只声明这里使用的接口。
declare module "*torrent-engine.cjs" {
  import type { EventEmitter } from "node:events";
  import type { Duplex } from "node:stream";
  export interface TorrentFile extends AsyncIterable<Uint8Array> {
    path: string;
    length: number;
    offset: number;
    type: string;
  }
  export interface Torrent extends EventEmitter {
    announce: string[];
    files: TorrentFile[];
    name: string;
    infoHash: string;
    pieceLength: number;
    pieces: unknown[];
    length: number;
  }
  export class TorrentClient extends EventEmitter {
    constructor(options: Record<string, unknown>);
    connectPeer: (target: { host: string; port: number }) => Duplex;
    destroyed: boolean;
    add(torrentId: string | Uint8Array, options: Record<string, unknown>): Torrent;
    destroy(): void;
  }
  const engine: { default: typeof TorrentClient };
  export default engine;
}
