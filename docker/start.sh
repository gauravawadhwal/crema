#!/bin/sh
# Crema answers straight away; the AI tools it was asked for arrive in the background.
node docker/install-clis.mjs &
exec node_modules/.bin/tsx server/main.ts
