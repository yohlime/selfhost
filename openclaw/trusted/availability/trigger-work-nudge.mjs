const r = await exec({ command: 'node /opt/openclaw-trusted/availability/availability.mjs --check work' });
const ok = r.status === 'completed' && r.exitCode === 0;
if (!ok) return { fire: false };
return { fire: true };