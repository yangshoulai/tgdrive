/** 设置：本机存储、下载与传输。 */
import { LoadingState } from "../ui";
import { DiskPanel } from "./disk-space";
import { StoreSettings, useStoreUsage } from "./local";
import { localStore } from "./native";
import { DownloadSettings, TransferReadError, UploadSettings, useTransferList } from "./transfers";
import { SignedOut } from "./settings-fields";

export function StorageSection({ onIndex }: { onIndex: () => void }) {
  const { usage, setUsage } = useStoreUsage(true);
  if (!usage) return <LoadingState label="正在读取本机存储…" />;
  if (usage.signedOut) return <SignedOut />;
  return <div className="dk-settings-embed">
    {<DiskPanel free={usage.freeBytes} onIndex={onIndex} refreshUsage={() => void localStore!.usage(true).then(setUsage).catch(() => undefined)} />}
    <StoreSettings usage={usage} setUsage={setUsage} />
  </div>;
}

export function TransfersSection() {
  const { list, setList, failed, retry } = useTransferList(false);
  if (failed) return <TransferReadError retry={retry} />;
  if (!list) return <LoadingState label="正在读取传输设置…" />;
  return <div className="dk-settings-embed"><DownloadSettings list={list} setList={setList} /><UploadSettings list={list} setList={setList} /></div>;
}
