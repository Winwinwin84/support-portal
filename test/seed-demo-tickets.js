// Clear all tickets and seed 50 realistic demo tickets across existing projects.
// Usage: node test/seed-demo-tickets.js
const db = require('../src/db');

const ISSUES = [
  ['PLC intermittent fault on {p}', 'Siemens S7-1500 throws intermittent CPU fault code 81E5 every 2-3 hours of runtime. No pattern to line speed or product changeover. Fault log attached from TIA Portal.'],
  ['Vision system rejecting good parts on {p}', 'Cognex In-Sight camera false-reject rate jumped from ~0.5% to 8% after last week\u2019s line regrade. Suspect lighting drift or changed inspection profile.'],
  ['Conveyor VFD tripping on overcurrent', 'Line conveyor VFD (Altivar 630) trips F0021 overcurrent roughly twice per shift under full load. Motor windings measured OK.'],
  ['HMI freeze requiring power cycle', 'PanelView Plus 7 HMI freezes touch input after 4-6 hours. Requires control cabinet power cycle. Tags still updating in background.'],
  ['Robot gripper losing vacuum alarm', 'Fanuc M-20 robot reports gripper vacuum low alarm (SRVO-54) intermittently during pick cycle. Suction cups replaced last month.'],
  ['Profinet device dropping from network', 'Remote IO node ET200SP drops off the Profinet ring 3-4 times per shift. Ring redundancy not recovering cleanly, CPU goes STOP briefly.'],
  ['Servo axis position drift after homing', 'Axis 3 (Y-travel) drifts 0.4-0.8 mm after every homing routine. Cause unknown, encoder cable checked visually OK.'],
  ['Safety door interlock fault on {p}', 'Category 1 stop triggered randomly by door 2 reed switch. Machine stops mid-cycle, scrap parts produced. Bypassed for testing - confirmed interlock circuit.'],
  ['Encoder counting wrong after motor swap', 'After replacing the conveyor drive motor, part counter over-counts by ~3% at speed above 0.5 m/s. Original encoder reused.'],
  ['Batch record upload failing to MES', 'Batch records intermittently fail to upload to MES (timeout). Manual retry usually works. Started after MES server migration.'],
  ['Excessive vibration on {p} spindle', 'Spindle vibration exceeded 7 mm/s ISO limit, machine auto-derates. Suspect bearing wear or coupling misalignment.'],
  ['Barcode scanner not reading printed labels', 'Fixed-mount DataMan scanner fails to read ~1 in 10 printed labels on the case packer. Print quality looks OK to operators.'],
  ['Worn out pneumatic diverter actuator', 'Pneumatic diverter cylinder on lane 3 slow/sticking mid-stroke, causing occasional jams at merge. Air pressure at manifold OK (6 bar).'],
  ['Machine clock drifting, timestamps wrong', 'Industrial PC clock drifts ~2 min/day, batch timestamps land in wrong hour. NTP config lost after last Windows update.'],
  ['Emergency stop circuit not resetting', 'E-stop chain on the infeed section will not reset after press; relay chatters. Only resets on second attempt. Safety-critical.'],
  ['Weigh checker rejecting within tolerance', 'Checkweighter rejects cartons measured inside spec band. Calibration with test weights passes. Suspect load cell grounding.'],
  ['Label applicator timing off at speed', 'Labels applied 5-8 mm low when line runs above 40 m/min. Timing mark sensor seems to lag at speed.'],
  ['Dry lubricator empty alarm despite full', 'Bijlma dry lubricator unit A shows empty alarm although cartridge is full. Level sensor suspect.'],
  ['Intermittent comms loss with old CNC', 'Heidenhain CNC on line 2 loses OPC UA connection every ~90 min. Session keepalive configured at 30 s. Old switchgear on this segment.'],
  ['Product skew at infeed, camera misaligned', 'Parts arrive skewed at the inspection station after format changeover to SKU 4471. Guide rails within spec. Camera FOV may need re-taught.']
];
const WORK = [
  'Remote session: reviewed fault buffers and PLC diagnostics, no hard fault found. Requested additional data logging.',
  'On site: replaced suspect component, ran 3-hour soak test, no recurrence. Monitoring over next shifts.',
  'Analyzed uploaded logs. Root cause identified, firmware/config updated on affected device.',
  'Adjusted parameters and re-taught teach pendants. Verified with production run of 500 cycles.',
  'Replaced worn part and greased mechanism. Cycle times back to spec.',
  'Rewrote section of ladder logic to handle the edge case. Downloaded and tested with production.',
  'Re-terminated cable and added ferrites. Signal noise on scope now clean.',
  'Updated HMI project to latest revision and cleared stale recipe cache. Rebooted terminal.',
  'Escalated to controls team for next visit; parts ordered. Temporary workaround documented for operators.',
  'Calibrated sensor against reference weights, verified linearity across range. Locked calibration.'
];
const INTERNAL = [
  'Suspect operator is overriding interlock with magnet - flag to safety officer if repeated.',
  'Machine is out of warranty; chargeable time applies.',
  'Similar fault seen on sister line last quarter - consider fleet-wide fix.',
  'Parts on backorder from supplier, ETA next week.',
  ''
];
const STATUS_PLAN = [
  ...Array(12).fill('Open'), ...Array(12).fill('In Progress'), ...Array(8).fill('Pending Customer'),
  ...Array(10).fill('Resolved'), ...Array(8).fill('Closed')
];

const rnd = arr => arr[Math.floor(Math.random() * arr.length)];
const daysAgo = d => new Date(Date.now() - d * 864e5).toISOString();
const shift = (s, h) => new Date(new Date(s).getTime() + h * 36e5).toISOString();

(async () => {
  try {
    const n = await db.run(`DELETE FROM tickets`);
    await db.run(`DELETE FROM ticket_seq`);
    await db.run(`DELETE FROM audit_log WHERE event LIKE 'ticket%' OR event LIKE 'digest%'`);
    console.log(`Removed ${n.rowCount} existing tickets.`);

    const projects = await db.all(`
      SELECT p.id, p.name AS project_name, p.company_id, c.name AS company_name
      FROM projects p JOIN companies c ON c.id = p.company_id
      ORDER BY p.id`);
    if (!projects.length) { console.log('No projects found — create companies/projects first.'); process.exitCode = 1; return; }
    const staff = await db.all(`SELECT id, name FROM users WHERE role = 'staff' AND active = 1`);
    const customers = await db.all(`SELECT id, name, company_id FROM users WHERE role = 'customer' AND active = 1`);
    console.log(`Seeding across ${projects.length} projects, ${staff.length} staff, ${customers.length} customers.`);

    const year = new Date().getFullYear();
    let seq = 0;
    const nextNo = () => `TKT-${year}-${String(++seq).padStart(4, '0')}`;

    await db.transaction(async (tx) => {
      for (let i = 0; i < 50; i++) {
        const proj = projects[i % projects.length];
        const status = STATUS_PLAN[i];
        const [titleTpl, desc] = rnd(ISSUES);
        const title = titleTpl.replace('{p}', proj.project_name);
        const ageDays = status === 'Open' ? 1 + Math.floor(Math.random() * 5)
          : status === 'In Progress' ? 3 + Math.floor(Math.random() * 10)
          : status === 'Pending Customer' ? 5 + Math.floor(Math.random() * 15)
          : 10 + Math.floor(Math.random() * 45);
        const issued = shift(daysAgo(ageDays), Math.floor(Math.random() * 8) + 1);
        const creator = customers.find(c => c.company_id === proj.company_id) || rnd(staff);
        const assignee = status === 'Open' ? null : rnd(staff);
        const updated = status === 'Open' ? issued : shift(issued, Math.floor(Math.random() * ageDays * 20) + 4);
        const no = nextNo();
        const insT = await tx.get(
          `INSERT INTO tickets (ticket_no, project_id, company_id, created_by, assignee_id, title, description, status, issued_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
          [no, proj.id, proj.company_id, creator.id, assignee ? assignee.id : null, title, desc, status, issued, updated]
        );
        const t = insT.id;
        await tx.run(
          `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [t, creator.id, 'Ticket Created', '', '', 'customer', issued]
        );
        if (assignee) {
          await tx.run(
            `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [t, assignee.id, 'Assignment', `Assigned to ${assignee.name}`, '', 'customer', shift(issued, 1)]
          );
        }
        if (status !== 'Open') {
          const nLogs = 1 + Math.floor(Math.random() * 3);
          for (let w = 0; w < nLogs; w++) {
            await tx.run(
              `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [t, assignee.id, 'Work Done', rnd(WORK), rnd(INTERNAL), Math.random() < 0.25 ? 'internal' : 'customer',
                shift(issued, (w + 1) * (Math.floor(Math.random() * 20) + 6))]
            );
          }
        }
        if (status === 'Resolved' || status === 'Closed') {
          await tx.run(
            `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [t, assignee.id, 'Status Change', `Issue resolved. ${rnd(WORK)}`, '', 'customer', updated]
          );
        }
        const fields = await tx.all(`SELECT * FROM project_fields WHERE project_id = $1 ORDER BY sort_order, id`, [proj.id]);
        for (const f of fields) {
          let v = '';
          if (f.type === 'select') { const opts = JSON.parse(f.options || '[]'); v = opts.length ? rnd(opts) : ''; }
          else if (f.type === 'date') v = daysAgo(Math.floor(Math.random() * ageDays) + 1).slice(0, 10);
          else if (f.type === 'textarea') v = 'Noted during shift handover; see machine log for details.';
          else v = rnd(['CNC-07', 'LINE-2', 'ROBOT-3', 'CV-114', 'PKG-05', 'PAL-02', 'VISION-1', 'PLC-A']);
          if (v) await tx.run(`INSERT INTO ticket_field_values (ticket_id, field_id, value) VALUES ($1, $2, $3)`, [t, f.id, v]);
        }
      }
      await tx.run(`INSERT INTO ticket_seq (year, last) VALUES ($1, $2)`, [year, seq]);
    });

    const counts = await db.all(`SELECT status, COUNT(*)::int AS c FROM tickets GROUP BY status`);
    const byProj = await db.all(`SELECT p.name, COUNT(*)::int AS c FROM tickets t JOIN projects p ON p.id = t.project_id GROUP BY p.id, p.name ORDER BY c DESC`);
    console.log('Seeded 50 tickets. Status mix:', counts.map(c => `${c.status}: ${c.c}`).join(', '));
    console.log('Per project:', byProj.map(p => `${p.name}: ${p.c}`).join(', '));
  } finally {
    await db.end();
  }
})();
