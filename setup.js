import fs from 'fs';
fs.writeFileSync('server.js', "import express from 'express';\nconst app = express();\napp.use(express.static('public'));\napp.get('/api/health', (_, r) => r.json({ ok: true }));\napp.listen(8080, () => console.log('http://localhost:8080'));\n");
fs.writeFileSync('public/index.html', "<!doctype html><html><body><h1>AutoBook QC</h1></body></html>");
console.log('Files written.');