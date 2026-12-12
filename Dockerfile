# 2.0 起镜像不含 FFmpeg：封面由网页与桌面版生成，M3U8 与 YouTube 在桌面版本机下载。
# 默认目标是轻量镜像；--target platform 额外安装 X 的解析组件（gallery-dl 与 yt-dlp）。

# 前端构建阶段：只把可复现的源码和锁文件带入镜像。
FROM node:22-alpine AS web-build

WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY web ./
RUN node build-apps.mjs

# 从固定的上游源码构建 RAR 解码库，只将共享库及对应源码和许可带入运行镜像。
FROM python:3.12-slim AS rar-build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl g++ make xz-utils \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build/rar
COPY native/rar ./
RUN sh build.sh /out

# 运行阶段：API 服务同时托管用户端根路径和 /admin/ 管理端。
FROM python:3.12-slim AS runtime

# CBR 与普通 7z 使用 libarchive，RAR 在线解压使用独立的 7-Zip 共享库。
RUN apt-get update && apt-get install -y --no-install-recommends libarchive-tools libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=rar-build /out/lib/ /usr/local/lib/tessera/
COPY --from=rar-build /out/licenses/ /app/licenses/7zip/
COPY licenses/7zip/NOTICE.md /app/licenses/7zip/NOTICE.md

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TGDRIVE_DATA_DIR=/data \
    TGDRIVE_HOST=0.0.0.0 \
    TGDRIVE_PORT=8000 \
    TGDRIVE_STATIC_DIR=/app/static \
    HOME=/home/tgdrive

WORKDIR /app
COPY pyproject.toml LICENSE ./
COPY src ./src
RUN pip install --no-cache-dir .

COPY --from=web-build /src/web/dist /app/static/

# /app 只需可读：不再 chown -R，避免在新层里把整个程序目录再复制一份。
RUN useradd --system --uid 10001 --create-home --home-dir /home/tgdrive tgdrive \
    && mkdir -p /data \
    && chown tgdrive:tgdrive /data

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 0755 /usr/local/bin/docker-entrypoint.sh

VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)"
# 不在这里写 USER：入口脚本以 root 修正数据目录权限后降权为 tgdrive（uid 10001）运行服务。
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["--data-dir", "/data", "--host", "0.0.0.0", "--static-dir", "/app/static"]

FROM runtime AS platform
RUN pip install --no-cache-dir '.[platform]' \
    && mkdir -p /app/licenses/platform \
    && pip download --no-cache-dir --no-deps --no-binary=:all: gallery-dl==1.32.16 -d /app/licenses/platform

# 未选择 --target platform 时使用轻量镜像。
FROM runtime AS final
