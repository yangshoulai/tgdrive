/** 桌面端的命令面板：文件、页面和操作沿用网页的面板，另外在智能索引开启时按内容查找。 */
import { useCallback, useEffect, useMemo, type ComponentProps } from "react";
import * as api from "../api";
import { baseName } from "../files";
import { CommandPalette, type ContentResult } from "../user/command-palette";
import { GridName } from "../user/files";
import { usePreview } from "../user/preview-host";
import { openSource, placeLabel, type Place } from "../user/source-link";
import { toast } from "../ui";
import { Highlight, IndexIcon, indexCovers, lead } from "./index-files";
import { smartIndex } from "./native";

type Hit = Place & { key: string; etag: string; kind: string; text: string; via?: string };
const LIMIT = 5;

export function DesktopPalette({ session, contents, onSearchIndex, ...props }: Omit<ComponentProps<typeof CommandPalette>, "contentSearch" | "onMoreContent"> & {
  session: api.Session; /** 智能索引已开启，且外壳支持。 */ contents: boolean; onSearchIndex: (query: string) => void;
}) {
  const preview = usePreview(), covers = useMemo(() => indexCovers(), []);
  useEffect(() => () => covers.close(), [covers]);
  const { csrf_token: csrf, bucket_id: bucket } = session;
  const search = useCallback(async (query: string): Promise<ContentResult[]> => {
    if (!smartIndex || !bucket) return [];
    const { hits } = await smartIndex({ op: "quickSearch", value: { q: query }, csrf, bucket }) as { hits: Hit[] };
    // 只按文件名命中的已经在「文件」里。
    return hits.filter(hit => hit.via && hit.via !== "path").slice(0, LIMIT).map(hit => {
      const place = placeLabel(hit.key, hit);
      return { key: hit.key, name: baseName(hit.key), hint: [hit.text, place, "/" + hit.key].filter(Boolean).join(" · "),
        visual: { icon: <IndexIcon hit={hit} covers={covers} offline={false} size="row" />, name: <GridName name={baseName(hit.key)} />,
          location: <>{place && <em>{place}</em>}<Highlight text={lead(hit.text, query, 24)} query={query} /></> },
        run: () => void openSource(preview, { ...hit, path: hit.key }, true).catch(reason => toast.error(api.errorMessage(reason, "无法打开文件"))) };
    });
  }, [csrf, bucket, covers, preview]);
  return <CommandPalette {...props} contentSearch={contents ? search : undefined} onMoreContent={onSearchIndex} />;
}
