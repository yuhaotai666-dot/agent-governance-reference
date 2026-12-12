# 一条命令跑起来：
#   docker build -t governed-agent .
#   docker run --rm -p 8000:8000 governed-agent
# 然后打开 http://127.0.0.1:8000/
FROM python:3.12-slim

WORKDIR /app

# 先只拷依赖清单，这样改代码时不用重新安装依赖
COPY requirements.txt requirements-web.txt ./
RUN pip install --no-cache-dir -r requirements-web.txt

COPY agentos ./agentos
COPY web ./web
COPY policies ./policies

# 数据库放在 /tmp：容器以普通用户运行时也能写（Hugging Face Spaces 就是这样）
ENV AGENTOS_DB=/tmp/agentos/web.sqlite3 \
    PORT=8000 \
    PYTHONUNBUFFERED=1

EXPOSE 8000

CMD ["sh", "-c", "python -m uvicorn agentos.api:app --host 0.0.0.0 --port ${PORT}"]
