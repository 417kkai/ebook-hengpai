FROM python:3.13-slim-trixie

ENV PYTHONUNBUFFERED=1 \
    QT_QPA_PLATFORM=offscreen \
    CONVERTER_PDF_FONT="Noto Serif CJK SC" \
    PORT=8080

RUN apt-get update \
    && apt-get install -y --no-install-recommends calibre fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --uid 10001 converter

WORKDIR /app
COPY server.py .
USER converter
EXPOSE 8080
CMD ["python", "server.py"]
