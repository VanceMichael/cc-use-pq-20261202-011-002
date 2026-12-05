import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { serve } from './server.js';
import type { Actor } from '../rules.js';

const directory = mkdtempSync(join(tmpdir(), 'referral-multi-demo-'));
let current = '2026-12-07T09:00:00.000Z';
const server = serve({ directory, clock: () => current, onError: error => console.error(error) });
server.listen(0, '127.0.0.1');
try {
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const desk: Actor = { role: 'desk', id: 'coordinator' };
    const enterprise: Actor = { role: 'enterprise', id: 'factory' };
    const finance: Actor = { role: 'finance', id: 'accountant' };
    const equip: Actor = { role: 'provider', id: 'equip-org' };
    const process: Actor = { role: 'provider', id: 'process-org' };
    const solo: Actor = { role: 'provider', id: 'solo-org' };
    let id = 0;
    async function call(actor: Actor, path: string, body?: object) {
        const response = await fetch(url + path, {
            method: body ? 'POST' : 'GET',
            headers: {
                'x-desk-role': actor.role,
                'x-desk-actor': actor.id,
                'content-type': 'application/json',
                'idempotency-key': 'multi-demo-' + ++id,
            },
            body: body && JSON.stringify(body),
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(JSON.stringify({ path, status: response.status, data }));
        }
        return data.result;
    }
    const cert = (id: string, capability: string, districts: string[]) => ({
        id, capability, districts,
        startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z',
        evidence: '合成资质档案',
    });
    await call(desk, '/providers', { id: equip.id, label: '设备诊断机构', district: 'north', accreditations: [cert('equip-acc', 'equipment', ['north'])] });
    await call(desk, '/providers', { id: process.id, label: '流程诊断机构', district: 'north', accreditations: [cert('process-acc', 'process', ['north'])] });
    await call(desk, '/providers', { id: solo.id, label: '南区独立诊断站', district: 'south', accreditations: [cert('solo-acc', 'diagnostics', ['south'])] });
    await call(finance, '/funds', { id: 'fund-n', district: 'north', year: 2026, budget: 200000, enterpriseLimit: 100000 });
    await call(finance, '/funds', { id: 'fund-s', district: 'south', year: 2026, budget: 200000, enterpriseLimit: 100000 });

    await call(equip, '/slots', {
        id: 'e-slot', providerId: equip.id, start: '2026-12-08T14:00:00.000Z', end: '2026-12-08T16:00:00.000Z',
        capacity: 1, capabilities: ['equipment'],
    });
    await call(process, '/slots', {
        id: 'p-slot', providerId: process.id, start: '2026-12-08T15:00:00.000Z', end: '2026-12-08T17:00:00.000Z',
        capacity: 1, capabilities: ['process'],
    });
    await call(solo, '/slots', {
        id: 's-slot', providerId: solo.id, start: '2026-12-09T10:00:00.000Z', end: '2026-12-09T11:00:00.000Z',
        capacity: 1, capabilities: ['diagnostics'],
    });

    const stages = ['intake', 'assessment', 'handoff'] as const;
    const scope = stages.map((stage, index) => ({ stage, amount: 1000 * (index + 1), withinHours: 24 * (index + 1) }));
    await call(enterprise, '/plans', {
        id: 'multi-demo-1', enterpriseId: enterprise.id, totalCap: 60000,
        summary: '同一企业三个厂区的生产诊断统筹',
        sites: [
            {
                id: 'east-line', district: 'north', place: '华东一号厂区（设备+流程联合看线）',
                windows: [{ from: '2026-12-08T13:00:00.000Z', to: '2026-12-08T18:00:00.000Z' }],
                parties: [
                    { party: 'equipment', capability: 'equipment', title: '设备点检与停机核查' },
                    { party: 'process', capability: 'process', title: '工艺流程与交接核查' },
                ],
            },
            {
                id: 'south-line', district: 'south', place: '华南二号厂区（独立诊断）',
                windows: [{ from: '2026-12-09T09:00:00.000Z', to: '2026-12-09T18:00:00.000Z' }],
                parties: [{ party: 'equipment', capability: 'diagnostics', title: '独立生产诊断' }],
            },
        ],
    });

    const planPrefix = '/plans/multi-demo-1';
    await call(equip, `${planPrefix}/sites/east-line/parties/equipment/offers`, { id: 'e-offer', slotId: 'e-slot', minutesHeld: 1440, scope });
    await call(process, `${planPrefix}/sites/east-line/parties/process/offers`, { id: 'p-offer', slotId: 'p-slot', minutesHeld: 1440, scope });
    await call(solo, `${planPrefix}/sites/south-line/parties/equipment/offers`, { id: 's-offer', slotId: 's-slot', minutesHeld: 1440, scope });

    // 独立厂区先确认，不等待联合厂区协调
    await call(enterprise, `${planPrefix}/sites/south-line/confirm`, {
        selections: [{ party: 'equipment', offerId: 's-offer' }],
    });
    // 联合厂区双方同时确认（相交窗口 15:00-16:00）
    const joint = await call(enterprise, `${planPrefix}/sites/east-line/confirm`, {
        selections: [
            { party: 'equipment', offerId: 'e-offer' },
            { party: 'process', offerId: 'p-offer' },
        ],
    });

    // 联合厂区履约、验收、联合意见
    current = '2026-12-08T15:30:00.000Z';
    for (const [party, actor, prefix] of [
        ['equipment', equip, `${planPrefix}/sites/east-line/parties/equipment`],
        ['process', process, `${planPrefix}/sites/east-line/parties/process`],
    ] as const) {
        await call(actor, `${prefix}/attend`, {});
        for (const stage of stages) {
            const evidence = `${party}-${stage}`;
            await call(actor, `${prefix}/stages/${stage}/report`, { evidence, note: `${party} ${stage} 凭证` });
            await call(enterprise, `${prefix}/stages/${stage}/review`, { evidence, decision: 'accepted', note: '企业验收' });
        }
        await call(actor, `${prefix}/invoices`, {
            id: `inv-${party}`, amount: 6000,
            evidence: stages.map(stage => `${party}-${stage}`),
        });
        await call(finance, `${prefix}/invoices/inv-${party}/review`, {
            decision: 'approved', note: '按已接受事项核销', receipt: `receipt-${party}`,
        });
    }
    await call(desk, `${planPrefix}/sites/east-line/opinion`, { evidence: 'joint-opinion-1', note: '两方同场看线联合意见' });
    await call(enterprise, `${planPrefix}/sites/east-line/opinion/review`, {
        evidence: 'joint-opinion-1', decision: 'accepted', note: '接受联合意见',
    });

    // 独立厂区次日完成
    current = '2026-12-09T10:30:00.000Z';
    const soloPrefix = `${planPrefix}/sites/south-line/parties/equipment`;
    await call(solo, `${soloPrefix}/attend`, {});
    for (const stage of stages) {
        const evidence = `solo-${stage}`;
        await call(solo, `${soloPrefix}/stages/${stage}/report`, { evidence, note: `独立厂区 ${stage}` });
        await call(enterprise, `${soloPrefix}/stages/${stage}/review`, { evidence, decision: 'accepted', note: '企业验收' });
    }
    await call(solo, `${soloPrefix}/invoices`, { id: 'inv-solo', amount: 6000, evidence: stages.map(stage => `solo-${stage}`) });
    await call(finance, `${soloPrefix}/invoices/inv-solo/review`, {
        decision: 'approved', note: '独立厂区材料齐全', receipt: 'receipt-solo',
    });

    const view = await call(enterprise, `${planPrefix}`);
    const materials = await call(enterprise, `${planPrefix}/materials`);
    const north = await call(finance, '/funds/fund-n/reconcile');
    const south = await call(finance, '/funds/fund-s/reconcile');
    console.log(JSON.stringify({
        plan: view.id,
        totalCap: view.totalCap,
        usage: view.usage,
        sites: view.sites.map((site: any) => ({
            id: site.id, district: site.district, joint: site.joint, status: site.status,
            missingParties: site.missingParties, meetingWindow: site.meetingWindow,
            opinion: site.opinion?.status,
            parties: site.parties.map((p: any) => ({ party: p.party, state: p.state, provider: p.provider?.id, slot: p.slot, funding: p.funding })),
        })),
        materialsSites: materials.sites.length,
        reconciled: { north: north.balanced, south: south.balanced, northPaid: north.paid, southPaid: south.paid },
        jointMeeting: joint.meetingWindow,
    }, null, 2));
} finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
}
