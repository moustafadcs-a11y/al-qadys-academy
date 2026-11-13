# Builds the AlQady's Academy app for any hosting provider that runs containers.
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .
COPY public ./public
COPY content ./content
ENV HOST=0.0.0.0 PORT=8000 TRUST_PROXY=1 PYTHONUNBUFFERED=1
EXPOSE 8000
CMD ["python", "server.py"]
