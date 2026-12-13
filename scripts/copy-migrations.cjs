const fs = require('fs');
fs.cpSync('src/db/migrations', 'dist/db/migrations', { recursive: true });
console.log('migrations copied to dist/db/migrations');
