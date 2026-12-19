# SCRUM-122 only: reproducible helper profile, not the production application image.
FROM node:26.15.1-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-gi python3-cairo python3-gi-cairo gir1.2-pango-1.0 gir1.2-gstreamer-1.0 \
    gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav ffmpeg \
    gstreamer1.0-x fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/fixture
RUN npm install --no-audit --no-fund --save-exact mediasoup@3.32.2 \
    && chmod -R a+rX /opt/fixture
USER node
ENV PYTHONDONTWRITEBYTECODE=1
ENTRYPOINT ["python3", "/spikes/spike-recording-dynamic.py"]
