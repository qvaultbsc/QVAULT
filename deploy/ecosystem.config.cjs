// pm2 process file: pm2 start deploy/ecosystem.config.cjs
// The web server reads mainnet/.env; put the site behind a TLS reverse proxy (see README).
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'qvault',
      script: 'web/server.mjs',
      cwd: path.resolve(__dirname, '..'),
      env: { QV_MODE: 'mainnet' },
      autorestart: true,
      max_memory_restart: '1G',
    },
  ],
};
