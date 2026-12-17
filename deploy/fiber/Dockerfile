FROM nervos/fiber:0.9.1
RUN apt-get update && apt-get install -y --no-install-recommends nodejs && rm -rf /var/lib/apt/lists/*
ENV PORT=8227
COPY config.yml /config.yml
ENV FIBER_CONFIG=/config.yml
COPY entrypoint.sh /usr/local/bin/render-entrypoint.sh
COPY proxy.js /usr/local/bin/proxy.js
RUN chmod +x /usr/local/bin/render-entrypoint.sh
EXPOSE 8227
ENTRYPOINT ["/usr/local/bin/render-entrypoint.sh"]