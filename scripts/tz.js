'use strict';

// Pin the build to UTC so a local build matches the GitHub Actions one. Post URLs carry the date in the
// process time zone, and the live URLs were made in UTC, so this keeps them stable wherever we build.
process.env.TZ = 'UTC';
