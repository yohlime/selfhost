const r = await exec({ command: 'node /opt/openclaw-trusted/availability/availability.mjs --check window --from 2027-01-04 --to 2027-01-08' });
const ok = r.status === 'completed' && r.exitCode === 0;
if (!ok) return { fire: false };
return { fire: true, message: 'Chief-of-staff briefing trial window (2027-01-04..08, weekdays 07:00, availability-gated) is open.' };