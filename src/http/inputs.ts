import { cap, instant, ServiceError, type Actor } from '../rules.js';
import { capabilities } from '../providers/catalog.js';
import { stageNames } from '../delivery/work.js';
import { partyKinds } from '../plans/plan.js';
import type { IncomingHttpHeaders } from 'node:http';

const reserved = new Set(Object.getOwnPropertyNames(Object.prototype));

export function identifier(value: unknown, label: string): string {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value) || reserved.has(value)) {
        cap('invalid_identifier', `${label} 应为 1 到 64 位字母、数字、连字符或下划线`);
    }
    return value;
}

export function text(value: unknown, label: string, limit: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) {
        cap('invalid_text', `${label} 必须填写且最多 ${limit} 字符`);
    }
    return value.trim();
}

export function int(value: unknown, label: string, minimum: number, maximum: number): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        cap('invalid_number', `${label} 须为 ${minimum} 到 ${maximum} 的整数`);
    }
    return value;
}

export function choice<T extends string>(value: unknown, label: string, options: readonly T[]): T {
    if (typeof value !== 'string' || !options.includes(value as T)) {
        cap('invalid_option', `${label} 不在支持范围中`);
    }
    return value as T;
}

export function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        cap('invalid_object', '请求体须为 JSON 对象');
    }
    return value as Record<string, unknown>;
}

export function list<T>(value: unknown, label: string, min: number, max: number, read: (item: unknown) => T): T[] {
    if (!Array.isArray(value) || value.length < min || value.length > max) {
        cap('invalid_list', `${label} 需要提供 ${min} 到 ${max} 项`);
    }
    return value.map(read);
}

export function optional<T>(value: unknown, read: (item: unknown) => T): T | undefined {
    return value === undefined ? undefined : read(value);
}

export function actor(headers: IncomingHttpHeaders): Actor {
    const role = headers['x-desk-role'];
    const who = headers['x-desk-actor'];
    if (!role || !who) {
        throw new ServiceError(401, 'actor_required', '需指定办事角色及编号');
    }
    return { role: choice(role, '办理角色', ['desk', 'finance', 'provider', 'enterprise']), id: identifier(who, '角色编号') };
}

export function certificate(value: unknown) {
    const item = object(value);
    return {
        id: identifier(item.id, '资质证号'),
        capability: choice(item.capability, '服务类型', capabilities),
        districts: list(item.districts, '资质覆盖地区', 1, 32, entry => identifier(entry, '地区')),
        startsAt: instant(item.startsAt, '资质生效时间'),
        endsAt: instant(item.endsAt, '资质截止时间'),
        evidence: text(item.evidence, '资质依据', 200),
    };
}

export function certificateList(value: unknown) {
    return list(value, '资质', 1, 64, certificate);
}

export function providerInput(data: Record<string, unknown>) {
    return {
        id: identifier(data.id, '机构编号'),
        label: text(data.label, '机构名称', 100),
        district: identifier(data.district, '机构所在地区'),
        accreditations: certificateList(data.accreditations),
    };
}

export function slotInput(data: Record<string, unknown>) {
    return {
        id: identifier(data.id, '时段编号'),
        providerId: identifier(data.providerId, '服务机构'),
        start: instant(data.start, '开始时间'),
        end: instant(data.end, '结束时间'),
        capacity: int(data.capacity, '可预约名额', 1, 32),
        capabilities: list(data.capabilities, '开放事项', 1, capabilities.length, item => choice(item, '服务事项', capabilities)),
    };
}

export function money(value: unknown, label: string) {
    return int(value, label, 1, 1_000_000_000);
}

export function requestInput(data: Record<string, unknown>) {
    return {
        id: identifier(data.id, '请求编号'),
        enterpriseId: identifier(data.enterpriseId, '受益企业'),
        district: identifier(data.district, '受益企业所属地区'),
        capability: choice(data.capability, '服务事项', capabilities),
        summary: text(data.summary, '企业当前待办事项', 2000),
        openFrom: instant(data.openFrom, '最早服务时间'),
        openUntil: instant(data.openUntil, '最晚服务时间'),
        maximumQuote: money(data.maximumQuote, '企业报价上限'),
    };
}

export function offerInput(data: Record<string, unknown>) {
    return {
        id: identifier(data.id, '邀约编号'),
        slotId: identifier(data.slotId, '预约时段'),
        minutesHeld: int(data.minutesHeld, '待答复分钟数', 1, 1440),
        scope: list(data.scope, '报价范围', 3, 3, entry => {
            const line = object(entry);
            return {
                stage: choice(line.stage, '报价事项阶段', stageNames),
                amount: money(line.amount, '阶段报价'),
                withinHours: int(line.withinHours, '预约后的交付时限（小时）', 1, 720),
            };
        }),
    };
}

export function programInput(data: Record<string, unknown>) {
    return {
        id: identifier(data.id, '资金计划编号'),
        district: identifier(data.district, '资金归属地区'),
        year: int(data.year, '资金年度', 2020, 2100),
        budget: money(data.budget, '计划额度'),
        enterpriseLimit: money(data.enterpriseLimit, '单企业年度额度'),
    };
}

function windowInput(value: unknown) {
    const item = object(value);
    return {
        from: instant(item.from, '窗口起始时间'),
        to: instant(item.to, '窗口结束时间'),
    };
}

function partyRequirementInput(value: unknown) {
    const item = object(value);
    return {
        party: choice(item.party, '承担方类别', partyKinds),
        capability: choice(item.capability, '服务事项', capabilities),
        title: optional(item.title, entry => text(entry, '事项说明', 200)),
    };
}

export function siteInput(value: unknown) {
    const data = object(value);
    const windows = list(data.windows, '厂区可用窗口', 1, 5, windowInput);
    for (const window of windows) {
        if (window.from >= window.to) {
            cap('site_window', '厂区可用窗口结束须晚于起始');
        }
    }
    const parties = list(data.parties, '需参加的服务事项', 1, 2, partyRequirementInput);
    const kinds = new Set(parties.map(party => party.party));
    if (kinds.size !== parties.length) {
        cap('site_party_duplicate', '同一厂区的同一承担方不可重复');
    }
    if (parties.length === 2 && !(kinds.has('equipment') && kinds.has('process'))) {
        cap('site_parties_invalid', '必须联合办理的厂区须同时包含设备机构与流程机构');
    }
    return {
        id: identifier(data.id, '厂区编号'),
        district: identifier(data.district, '厂区地点地区'),
        place: optional(data.place, entry => text(entry, '厂区地点说明', 200)),
        windows,
        parties,
    };
}

export function planInput(data: Record<string, unknown>) {
    const id = identifier(data.id, '多厂区计划编号');
    const sites = list(data.sites, '厂区清单', 1, 12, siteInput);
    const siteIds = new Set<string>();
    const legPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
    for (const site of sites) {
        if (siteIds.has(site.id)) {
            cap('site_exists_in_plan', '同一计划内厂区编号不可重复');
        }
        siteIds.add(site.id);
        for (const party of site.parties) {
            const legId = `${id}-${site.id}-${party.party}`;
            if (!legPattern.test(legId)) {
                cap('plan_identifier_too_long', '计划或厂区编号过长，组合后的履约单编号须为 64 字符以内');
            }
        }
    }
    return {
        id,
        enterpriseId: identifier(data.enterpriseId, '受益企业'),
        totalCap: money(data.totalCap, '企业确认的计划总额上限'),
        summary: text(data.summary, '多厂区办理说明', 2000),
        sites,
    };
}

export function planSelectionInput(data: Record<string, unknown>) {
    const selections = list(data.selections, '厂区确认选择', 1, 2, value => {
        const item = object(value);
        return {
            party: choice(item.party, '承担方类别', partyKinds),
            offerId: identifier(item.offerId, '报价编号'),
        };
    });
    const parties = new Set<string>();
    for (const selection of selections) {
        if (parties.has(selection.party)) {
            cap('duplicate_party_selection', '同一承担方只能选择一条报价');
        }
        parties.add(selection.party);
    }
    return selections;
}

export function opinionInput(data: Record<string, unknown>) {
    return {
        evidence: identifier(data.evidence, '联合意见凭证'),
        note: text(data.note, '联合意见说明', 500),
    };
}

export function opinionReviewInput(data: Record<string, unknown>) {
    return {
        evidence: identifier(data.evidence, '联合意见凭证'),
        decision: choice(data.decision, '验收结论', ['accepted', 'returned'] as const),
        note: text(data.note, '验收说明', 500),
    };
}

export function queryNumber(params: URLSearchParams, name: string, fallback: number, min: number, max: number) {
    const raw = params.get(name);
    if (raw === null) {
        return fallback;
    }
    if (!/^\d+$/.test(raw)) {
        cap('invalid_query_number', `${name} 必须是十进制整数`);
    }
    return int(Number(raw), name, min, max);
}
