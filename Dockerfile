# gym-ui — static PWA served by unprivileged nginx.
FROM nginxinc/nginx-unprivileged:1.27-alpine

# nginx-unprivileged runs as UID 101 and listens on 8080 by default.
COPY --chown=101:101 docker/default.conf /etc/nginx/conf.d/default.conf
COPY --chown=101:101 docker/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY docker/40-render-config.sh /docker-entrypoint.d/40-render-config.sh
USER root
RUN chmod +x /docker-entrypoint.d/40-render-config.sh
USER 101

# Image layout: the landing page (repo landing/) at the html root, the PWA
# (repo root files) under /app/. See docker/default.conf.
COPY --chown=101:101 index.html theme-boot.js boot-loader.js styles.css app.js muscle-art.js muscle-map.js splits.js ui.js mascot.js coach-consent.js coach.js checkin.js chat.js food.js sync.js net.js offline.html offline.js auth-email.js auth-email.css privacy.js privacy.css onboarding.js onboarding.css survey.js survey.css terms-update.js motion.js motion.css celebrate.js verify.js swap.js rest-days.js calendar.js workout-builder.js header.js feedback.js native-shell.js notifications.js profile.js watch.js watch.css toast.js dom.js service-worker.js manifest.json config.js app-config.js force-update.js admin.html admin.js admin.css /usr/share/nginx/html/app/
COPY --chown=101:101 vendor/ /usr/share/nginx/html/app/vendor/
COPY --chown=101:101 icons/ /usr/share/nginx/html/app/icons/
COPY --chown=101:101 clips/ /usr/share/nginx/html/app/clips/
COPY --chown=101:101 fonts/ /usr/share/nginx/html/app/fonts/
COPY --chown=101:101 tour.js tour.css watch-screen.js watch-screen.css /usr/share/nginx/html/app/
COPY --chown=101:101 landing/ /usr/share/nginx/html/
COPY --chown=101:101 icons/ /usr/share/nginx/html/icons/

# Bake a content hash of the precached assets (the ASSETS list in
# service-worker.js) into CACHE_NAME at build time — this is what makes SW
# cache busting automatic instead of a hand-maintained "athlex-vNN" bump.
# Identical asset content always hashes the same (no needless invalidation
# on a no-op rebuild); any real content change yields a new CACHE_NAME, and
# service-worker.js's own activate handler deletes whatever old cache key
# doesn't match it. Keep this file list in sync with ASSETS.
# sha256sum/cut/sed are all busybox applets already present in this Alpine
# base image, so no extra tooling is needed.
RUN cd /usr/share/nginx/html/app && \
    HASH=$(cat index.html theme-boot.js boot-loader.js styles.css app.js muscle-art.js muscle-map.js splits.js ui.js mascot.js coach-consent.js coach.js checkin.js chat.js food.js sync.js net.js offline.html offline.js \
        auth-email.js auth-email.css privacy.js privacy.css onboarding.js onboarding.css survey.js survey.css terms-update.js motion.js motion.css \
        celebrate.js verify.js swap.js rest-days.js calendar.js workout-builder.js header.js feedback.js native-shell.js notifications.js profile.js watch.js watch.css toast.js dom.js config.js app-config.js force-update.js manifest.json \
        tour.js tour.css watch-screen.js watch-screen.css \
        vendor/html2canvas.min.js icons/logo-etq.svg icons/coach.svg icons/avatar-default.svg icons/icon-192-etq.png icons/icon-512-etq.png \
        icons/icon-maskable-192-etq.png icons/icon-maskable-512-etq.png \
        icons/apple-touch-icon-etq.png icons/favicon-32-etq.png icons/favicon-16-etq.png \
        fonts/readex-pro-var.woff2 | sha256sum | cut -c1-12) && \
    sed "/^const CACHE_NAME/s/__CACHE_HASH__/${HASH}/" service-worker.js > /tmp/service-worker.js.tmp && \
    cat /tmp/service-worker.js.tmp > service-worker.js && \
    rm /tmp/service-worker.js.tmp

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["wget", "-qO-", "http://127.0.0.1:8080/healthz"]
