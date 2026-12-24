# Serves the release that check.mjs has verified, from the disk of this pod, and for the pages that are still open
# what is only in the release before it, verified too. It takes the place of proxy.inc in every content location of
# spa.conf: same paths, same headers, same errors.
# `current` is a link that changes in one step, and nginx opens it again for every request.
# A file that neither has is a true 404 that no browser keeps, never index.html: the page then knows that it must be loaded again.
root /site/current;
try_files /files$spa_upstream_path /former/files$spa_upstream_path =404;

# The types that publish.mjs gave to the objects (CONTENT_TYPES).
charset utf-8;
charset_types text/css text/javascript text/plain;
types {
    text/html                   html;
    text/javascript             js mjs;
    text/css                    css;
    text/plain                  txt;
    application/json            json map;
    application/manifest+json   webmanifest;
    application/wasm            wasm;
    application/xml             xml;
    image/png                   png;
    image/jpeg                  jpg jpeg;
    image/gif                   gif;
    image/svg+xml               svg;
    image/webp                  webp;
    image/x-icon                ico;
    font/woff                   woff;
    font/woff2                  woff2;
    font/ttf                    ttf;
    audio/mpeg                  mp3;
    audio/ogg                   ogg;
    audio/wav                   wav;
    video/mp4                   mp4;
}
