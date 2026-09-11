# One self-contained page. Build + test, then serve it from nginx.
#
# THE TESTS RUN HERE DELIBERATELY. This project has no CI — that is a decision,
# not an omission (see scripts/nameguard.sh for why a leak guard must not run in
# a hosted workflow). The pre-push hook and this build are therefore the only
# two gates that exist, and the hook can be skipped with --no-verify. Running
# the suite in the builder stage means a red test cannot become a running
# container.

FROM node:22-alpine AS builder

WORKDIR /app

# There is no `npm install` in this file and there never should be. The project
# has zero runtime and zero dev dependencies; `node --test` is the whole
# harness. If a line like `RUN npm ci` ever appears here, something has gone
# wrong upstream of this file.
COPY package.json ./
COPY scripts/ ./scripts/
COPY src/ ./src/
COPY test/ ./test/

# Among other things this asserts that the built page references no
# subresources, which is the property that makes the app correct at any mount
# point without knowing what that mount point is.
#
# `node --test` with no path argument, deliberately. Passing `test/` works on
# Node 22 and FAILS on Node 25, which resolves the bare word as a module
# specifier and reports "Cannot find module …/test" — an error that reads like
# a missing dependency rather than a changed CLI contract. Auto-discovery has
# the same reach and does not move between majors.
RUN node --test

ARG GIT_SHA=""
ARG BUILD_TIME=""
ENV GIT_SHA=$GIT_SHA BUILD_TIME=$BUILD_TIME

# Built here rather than copied in, so the deployed page carries the real commit
# sha in its build stamp. update.sh asserts on that stamp from the outside,
# which is how a stale image gets caught — an image too old to report its own
# staleness cannot be asked whether it is current.
RUN node scripts/build.js && test -s dist/index.html


FROM nginx:1.27-alpine AS server

COPY --from=builder /app/dist/index.html /usr/share/nginx/html/index.html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
