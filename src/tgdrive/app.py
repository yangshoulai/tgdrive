"""默认应用工厂和本地开发启动入口。"""

from __future__ import annotations

import argparse
import logging
import os
import time
from pathlib import Path

from .accounts import AccountService
from .api import AdminApi, UserApi
from .assistant import AssistantService
from .asgi import TgDriveASGI
from .blobengine import BlobEngine
from .blobstore import LocalDiskBlobStore
from .context import AppContext
from .keystore import KeyStore
from .backup_remote import RemoteBackup
from .maintenance import MaintenanceScheduler, MaintenanceService
from .metadata import Metadata
from .metrics import TrafficMetrics
from .objects import ObjectService
from .offline.resources import ResourceSettings
from .offline.service import OfflineDownloads
from .telegram.bot import InteractionBot
from .s3.auth import ClientAuthStore
from .s3.gateway import S3Gateway
from .replicas import Replicator
from .settings import SystemSettings
from .telegram.config import ConfiguredBlobStore, TelegramBotConfigStore
from .thumbnails import ThumbnailService
from .version import __version__
from .work import PasswordWork


def create_app(data_dir: str | Path = "./data", *, static_dir: str | Path | None = None,
               s3_host: str | None = None, secure_cookies: bool = True,
               public_base_url: str | None = None, s3_endpoint: str | None = None,
               run_scheduler: bool = True, transfer_concurrency: int = 8, bucket_concurrency: int = 6,
               audit_retention_days: int = 0, resource_mode: str = "auto",
               offline_concurrency: int = 1, offline_bandwidth_kib: int = 0,
               offline_reserve_mib: int = 512, offline_x: bool = False,
               offline_proxy: str = "", telegram_bot_api_url: str = "", telegram_bot_api_dir: str = "") -> TgDriveASGI:
    root = Path(data_dir).expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    if not os.access(root, os.W_OK | os.X_OK):
        # 比 sqlite 的 “unable to open database file” 更容易看懂：最常见的原因是目录属主与运行用户不一致。
        raise SystemExit(f"数据目录 {root} 不可写（当前用户 uid={os.getuid()}）。请修改目录权限，例如：chown -R {os.getuid()} {root}；"
                         "使用 Docker 时容器默认以 uid 10001 运行，宿主机挂载目录需要对它可写。")
    metadata = Metadata(root / "meta.db")
    keystore = KeyStore(metadata)
    telegram_bots = TelegramBotConfigStore(metadata, keystore)
    local_store = LocalDiskBlobStore(root / "blobs")
    store = ConfiguredBlobStore(metadata, keystore, local_store, telegram_bots)
    engine = BlobEngine(metadata, store, keystore=keystore,
                        transfer_concurrency=transfer_concurrency, bucket_concurrency=bucket_concurrency)
    objects = ObjectService(metadata, engine)
    accounts = AccountService(metadata, keystore)
    resources = ResourceSettings(metadata, root, {"mode": resource_mode, "concurrency": offline_concurrency,
        "bandwidth_kib": offline_bandwidth_kib, "reserve_mib": offline_reserve_mib,
        "x_enabled": offline_x, "proxy": offline_proxy,
        # 启动参数只是默认值；管理员在「下载与资源」保存后以控制台设置为准，随时生效。
        "transfer_concurrency": max(1, min(32, transfer_concurrency)),
        "bucket_concurrency": max(1, min(32, bucket_concurrency, transfer_concurrency))})
    def apply_resources(config):
        low = config["mode"] == "low" or config["concurrency"] == 1
        engine.transfers.set_limits(config["transfer_concurrency"], config["bucket_concurrency"])
        engine.upload_slots.set_limit(config["upload_concurrency"])
        engine.upload_requests.set_limit(config["upload_concurrency"] * 2)
        engine.small_reads.set_limit(config["thumbnail_concurrency"])
        engine.upload_rate.set_rate(config["upload_kib"] * 1024)
        store.set_bot_interval(config["bot_interval_ms"] / 1000)
        engine.upload_concurrency, engine.read_ahead = (1, 1) if low else (3, 2)
    resources.on_change = apply_resources
    apply_resources(resources.effective())
    # 小容器不能在下载缓冲之外再同时分配两份口令计算内存。
    accounts.password_work = PasswordWork(1 if resources.effective()["concurrency"] == 1 else 2)
    offline = OfflineDownloads(accounts, objects, resources)
    thumbnails = ThumbnailService(accounts, objects, resources)
    accounts.on_disable = offline.pause_user
    clients = ClientAuthStore(metadata, keystore=keystore)
    s3 = S3Gateway(objects, clients)
    metrics = TrafficMetrics()
    maintenance = MaintenanceService(metadata, engine, store, keystore, backup_dir=root / "backups",
                                     audit_retention_days=audit_retention_days)
    maintenance.scrub.budget_source = lambda: resources.config()["scrub_daily_mib"] * 1024 * 1024
    # 元数据备份的独立 Bot 与频道（backup_remote.py）；存储通道的 Bot 不能用作备份 Bot。
    maintenance.remote_backup = RemoteBackup(metadata, keystore, storage_bot_ids=lambda: [
        telegram_bots.token(int(row["id"])).split(":", 1)[0] for row in telegram_bots.list()])
    maintenance.trash_purger = objects.purge_expired_trash  # 回收站条目保留 30 天后自动永久删除

    async def migrate_thumbnails() -> dict[str, int]:
        # 旧版内联在数据库里的缩略图逐张转存为对象：每张是一条 Telegram 消息，实际速度由 Bot 发送间隔决定；
        # 每轮最多占用 240 秒，不与正常上传长时间争抢发送频率。
        started = time.monotonic()
        adopted = await objects.adopt_legacy_thumbnails(500, seconds=60)
        moved = await objects.migrate_thumbnails(5000, seconds=max(0.0, 240 - (time.monotonic() - started)))
        return {"adopted": adopted, "moved": moved, "inline": objects.inline_thumbnails()["count"],
                "swept": await objects.metadata.run_in_thread(objects.sweep_thumbnail_objects, 500)}
    maintenance.thumbnail_migrator = migrate_thumbnails
    context = AppContext(metadata, keystore, engine, accounts, objects, clients, s3, maintenance,
                         telegram_bots, store, SystemSettings(metadata, {"public_base_url": public_base_url, "s3_endpoint": s3_endpoint}), metrics)
    admin, user = AdminApi(accounts, objects, clients, maintenance, telegram_bots, metrics=metrics, storage=store), UserApi(accounts, objects, clients)
    admin.offline = offline
    replicator = Replicator(metadata, engine, store, pressure=resources.pressure)
    admin.replicator = user.replicator = replicator
    # 文件助手：渠道、对话留痕与调用日志；清理挂在维护任务上。
    assistant = AssistantService(accounts, objects, offline, user_api=user, settings=context.system_settings)
    maintenance.assistant_cleaner = assistant.cleanup
    maintenance.assistant_catalog = assistant.sync_catalog_if_due
    # Telegram 交互机器人：私聊里创建离线下载、保存文件、向文件助手提问，并推送下载完成提醒。
    telegram_bot = InteractionBot(accounts, objects, offline, assistant=assistant, settings=context.system_settings, resources=resources,
                                  api_url=telegram_bot_api_url, files_dir=telegram_bot_api_dir)
    offline.on_finished = telegram_bot.offline_finished
    app = TgDriveASGI(admin, user,
                      s3=s3, s3_host=s3_host, static_dir=static_dir, secure_cookies=secure_cookies,
                      settings=context.system_settings,
                      scheduler=MaintenanceScheduler(maintenance) if run_scheduler else None, metrics=metrics,
                      context=context, offline=offline, resources=resources, assistant=assistant, thumbnails=thumbnails,
                      telegram_bot=telegram_bot)
    app.metadata = context.metadata
    app.keystore = context.keystore
    app.engine = context.engine
    app.accounts = context.accounts
    app.objects = context.objects
    app.s3 = context.s3
    app.maintenance = context.maintenance
    app.telegram_bots = context.telegram_bots
    app.system_settings = context.system_settings
    app.assistant = assistant
    app.telegram_bot = telegram_bot
    app.replicator = replicator if run_scheduler else None

    def committed(info, scope=None) -> None:
        app.media.committed(info, scope)
        replicator.committed(info.key)
    objects.on_commit = committed
    return app


def restore_main(argv: list[str]) -> None:
    """tgdrive restore <备份文件> --data-dir <目录>：从加密备份恢复元数据库。必须先停止服务。"""
    import getpass

    from .errors import WrongPassphrase
    from .maintenance import restore_backup
    parser = argparse.ArgumentParser(prog="tgdrive restore", description="从加密备份恢复 tgdrive 元数据库（请先停止服务）")
    parser.add_argument("backup", help="备份文件路径（*.tgdbak）")
    parser.add_argument("--data-dir", default=os.environ.get("TGDRIVE_DATA_DIR", "./data"))
    args = parser.parse_args(argv)
    passphrase = getpass.getpass("备份时的加密口令：")
    try:
        target = restore_backup(args.backup, passphrase, args.data_dir)
    except (ValueError, WrongPassphrase) as exc:
        raise SystemExit(f"恢复失败：{str(exc) or '加密口令不正确'}") from exc
    print(f"已恢复到 {target}。原数据库已保留为 meta.db.before-restore-*。启动服务后用备份时的口令解锁。")


def verify_backup_main(argv: list[str]) -> None:
    """检查加密备份和样本分片，不打开运行中的数据库。"""
    import asyncio
    import getpass

    from .backup_verify import MAX_SAMPLE, verify_backup
    from .errors import WrongPassphrase

    parser = argparse.ArgumentParser(prog="tgdrive verify-backup", description="在隔离目录检查加密备份和样本分片")
    parser.add_argument("backup", help="备份文件路径（*.tgdbak）")
    parser.add_argument("--data-dir", default=os.environ.get("TGDRIVE_DATA_DIR", "./data"),
                        help="包含本地 blobs/ 副本的目录")
    parser.add_argument("--sample", type=int, default=3, metavar=f"0–{MAX_SAMPLE}",
                        help="每类存储最多抽查的分片数（默认 3；0 仅检查元数据）")
    parser.add_argument("--telegram", action="store_true", help="使用备份中的存储 Bot 凭据，从 Telegram 抽查分片")
    args = parser.parse_args(argv)
    if not 0 <= args.sample <= MAX_SAMPLE:
        parser.error(f"--sample 必须在 0 到 {MAX_SAMPLE} 之间")
    if args.telegram and not args.sample:
        parser.error("--telegram 需要大于 0 的抽样数量")
    passphrase = getpass.getpass("备份时的加密口令：")
    try:
        report = asyncio.run(verify_backup(args.backup, passphrase, args.data_dir,
                                           sample=args.sample, verify_telegram=args.telegram))
    except WrongPassphrase:
        raise SystemExit("检查失败：备份的加密口令校验失败") from None
    except ValueError as exc:
        raise SystemExit(f"检查失败：{exc}") from None
    except OSError:
        raise SystemExit("检查失败：无法读取备份或创建临时检查文件") from None

    print(f"备份元数据库：已通过解密、SQLite 结构、关联与密钥校验（版本 {report.schema_version}）")
    print(f"索引：异常对象记录 {report.object_record_errors}，分片记录不完整的内容 {report.incomplete_blobs}，"
          f"无效引用 {report.invalid_references}，缺少对应存储 Bot 的 Telegram 引用 {report.telegram_without_bot}")
    missed = False
    for label, group, enabled in (("本地", report.local, bool(args.sample)), ("Telegram", report.telegram, args.telegram)):
        print(f"{label}：{group.total} 个分片引用", end="")
        if not group.total:
            print()
        elif not enabled:
            print("，未抽查")
        else:
            print(f"，已检查 {group.checked}，通过 {group.passed}，缺失 {group.missing}，"
                  f"损坏 {group.corrupt}，无法访问 {group.unavailable}，超过单片上限 {group.oversized}"
                  + ("，已达到总读取预算" if group.budget_limited else ""))
            if not group.checked:
                missed = True
    print("抽样结果仅覆盖上述已检查的分片。")
    if missed:
        print("至少一种已选择的存储未完成任何样本检查。")
    if not report.ok or missed:
        raise SystemExit(1)


def audit_export_main(argv: list[str]) -> None:
    """导出加密审计归档；不读取或修改在线数据库。"""
    import getpass
    import secrets

    from .maintenance import EncryptedSnapshotStore
    parser = argparse.ArgumentParser(description="导出加密审计归档为 JSONL")
    parser.add_argument("archive")
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    target = Path(args.output).expanduser().resolve()
    if target.exists():
        raise SystemExit("输出文件已经存在，请使用新的文件名")
    staging = target.with_name(f".{target.name}.{secrets.token_hex(6)}.tmp")
    passphrase = getpass.getpass("归档时的加密口令：")
    try:
        EncryptedSnapshotStore.decrypt_to(args.archive, staging, passphrase, kind="audit-jsonl")
        # 硬链接原子发布且拒绝覆盖已有文件。
        os.link(staging, target)
    except (ValueError, OSError) as exc:
        raise SystemExit(f"导出失败：{exc}") from exc
    finally:
        staging.unlink(missing_ok=True)
    print(f"已导出到 {target}")


def main() -> None:
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "restore":
        restore_main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "verify-backup":
        verify_backup_main(sys.argv[2:])
        return
    if len(sys.argv) > 1 and sys.argv[1] == "audit-export":
        audit_export_main(sys.argv[2:])
        return
    parser = argparse.ArgumentParser(description="启动 tgdrive ASGI 服务")
    parser.add_argument("--version", action="version", version=f"tgdrive {__version__}")
    parser.add_argument("--data-dir", default=os.environ.get("TGDRIVE_DATA_DIR", "./data"))
    parser.add_argument("--host", default=os.environ.get("TGDRIVE_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("TGDRIVE_PORT", "8000")))
    parser.add_argument("--static-dir", default=os.environ.get("TGDRIVE_STATIC_DIR"))
    parser.add_argument("--s3-host", default=os.environ.get("TGDRIVE_S3_HOST"))
    parser.add_argument("--public-url", default=os.environ.get("TGDRIVE_PUBLIC_URL"),
                        help="公开访问地址的默认值，例如 https://drive.example.com；管理员可在控制台覆盖")
    parser.add_argument("--s3-endpoint", default=os.environ.get("TGDRIVE_S3_ENDPOINT"),
                        help="S3 Endpoint 的默认值，例如 https://s3.example.com；管理员可在控制台覆盖")
    parser.add_argument("--trusted-proxies", dest="forwarded_allow_ips",
                        default=os.environ.get("TGDRIVE_TRUSTED_PROXIES"),
                        help="信任 X-Forwarded-For/Proto 的代理 IP 或网段，逗号分隔；留空使用 Uvicorn 默认值")
    parser.add_argument("--insecure-cookies", action="store_true",
                        default=os.environ.get("TGDRIVE_INSECURE_COOKIES", "0") == "1")
    parser.add_argument("--transfer-concurrency", type=int, default=int(os.environ.get("TGDRIVE_TRANSFER_CONCURRENCY", "8")))
    parser.add_argument("--bucket-concurrency", type=int, default=int(os.environ.get("TGDRIVE_BUCKET_CONCURRENCY", "6")))
    parser.add_argument("--audit-retention-days", type=int, default=int(os.environ.get("TGDRIVE_AUDIT_RETENTION_DAYS", "0")),
                        help="审计日志归档期限；0 为永久保留，正数表示归档指定天数以前的记录")
    parser.add_argument("--resource-mode", choices=("auto", "low", "standard", "custom"), default=os.environ.get("TGDRIVE_RESOURCE_MODE", "auto"), help="资源预设；管理员配置优先，容器预算始终限制实际并发。standard 是旧值，按 auto 处理")
    parser.add_argument("--offline-concurrency", type=int, default=int(os.environ.get("TGDRIVE_OFFLINE_CONCURRENCY", "1")))
    parser.add_argument("--offline-bandwidth-kib", type=int, default=int(os.environ.get("TGDRIVE_OFFLINE_BANDWIDTH_KIB", "0")), help="离线下载总限速，KiB/s；0 不限速")
    parser.add_argument("--offline-reserve-mib", type=int, default=int(os.environ.get("TGDRIVE_OFFLINE_RESERVE_MIB", "512")))
    parser.add_argument("--offline-x", action="store_true", default=os.environ.get("TGDRIVE_OFFLINE_X", "0") == "1", help="允许 X 单条帖子的图片与视频下载，需本地平台组件")
    # 2.0 移除了服务端的 M3U8、YouTube（改在桌面版本机下载）；旧参数仍然接受，避免旧的启动配置报错。
    for removed in ("--offline-hls", "--offline-youtube"):
        parser.add_argument(removed, action="store_true", help=argparse.SUPPRESS)
    for removed in ("--offline-max-mib", "--youtube-max-height"):
        parser.add_argument(removed, help=argparse.SUPPRESS)
    parser.add_argument("--telegram-bot-api-url", default=os.environ.get("TGDRIVE_TELEGRAM_BOT_API_URL", ""),
                        help="自建 Telegram Bot API 服务地址（--local 模式），如 http://telegram-bot-api:8081；控制台设置优先")
    parser.add_argument("--telegram-bot-api-dir", default=os.environ.get("TGDRIVE_TELEGRAM_BOT_API_DIR", ""),
                        help="自建 Bot API 服务的工作目录在本容器内的挂载路径，默认 /var/lib/telegram-bot-api")
    parser.add_argument("--offline-proxy", default=os.environ.get("TGDRIVE_OFFLINE_PROXY", ""),
                        help="离线下载出站代理，http://主机:端口 或 socks5://主机:端口；启用后由代理解析域名")
    args = parser.parse_args()
    removed = [name for name in ("TGDRIVE_OFFLINE_HLS", "TGDRIVE_OFFLINE_YOUTUBE", "TGDRIVE_OFFLINE_MAX_MIB", "TGDRIVE_YOUTUBE_MAX_HEIGHT") if os.environ.get(name)]
    removed += [flag for flag, value in (("--offline-hls", args.offline_hls), ("--offline-youtube", args.offline_youtube),
                                         ("--offline-max-mib", args.offline_max_mib), ("--youtube-max-height", args.youtube_max_height)) if value]
    if removed:
        logging.getLogger("tgdrive").warning("已移除的启动参数不再生效：%s。M3U8 与 YouTube 请在桌面版的下载任务里本机下载。", "、".join(removed))
    try:
        import uvicorn
    except ImportError as exc:  # pragma: no cover
        raise SystemExit("请安装 uvicorn 后再启动服务") from exc
    uvicorn_options = {
        "host": args.host,
        "port": args.port,
    }
    if args.forwarded_allow_ips is not None:
        uvicorn_options["forwarded_allow_ips"] = args.forwarded_allow_ips
    app = create_app(args.data_dir, static_dir=args.static_dir, s3_host=args.s3_host,
                     secure_cookies=not args.insecure_cookies, public_base_url=args.public_url,
                     s3_endpoint=args.s3_endpoint, transfer_concurrency=args.transfer_concurrency,
                     bucket_concurrency=args.bucket_concurrency, audit_retention_days=args.audit_retention_days,
                     resource_mode=args.resource_mode, offline_concurrency=args.offline_concurrency,
                     offline_bandwidth_kib=args.offline_bandwidth_kib, offline_reserve_mib=args.offline_reserve_mib,
                     offline_x=args.offline_x,
                     offline_proxy=args.offline_proxy, telegram_bot_api_url=args.telegram_bot_api_url,
                     telegram_bot_api_dir=args.telegram_bot_api_dir)

    class Server(uvicorn.Server):
        """收到退出信号时先结束同步的事件流：uvicorn 会等现有连接断开，长连接不结束就停不下来。"""

        def handle_exit(self, sig, frame) -> None:
            app.folder_sync.close()
            super().handle_exit(sig, frame)

    server = Server(uvicorn.Config(app, **uvicorn_options))
    try:
        server.run()
    except KeyboardInterrupt:  # pragma: no cover
        pass
    if not server.started:
        raise SystemExit(3)


if __name__ == "__main__":
    main()
