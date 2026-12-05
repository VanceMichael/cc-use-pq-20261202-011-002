import * as plans from '../plans/plan.js';
import * as planViews from '../plans/views.js';
import type { QueryRoute } from './queries.js';

export const planQueries: QueryRoute[] = [
    {
        pattern: /^\/plans$/,
        run: ({ state, actor, now }) => {
            return Object.values(state.plans)
                .filter(plan => {
                    if (actor.role === 'desk' || actor.role === 'finance') {
                        return true;
                    }
                    if (actor.role === 'enterprise') {
                        return plan.enterpriseId === actor.id;
                    }
                    return planViews.planHasProvider(state, plan, actor.id);
                })
                .sort((a, b) => b.openedAt.localeCompare(a.openedAt) || a.id.localeCompare(b.id))
                .map(plan => ({
                    id: plan.id,
                    enterpriseId: plan.enterpriseId,
                    status: plan.status,
                    totalCap: plan.totalCap,
                    openedAt: plan.openedAt,
                    siteCount: plan.siteOrder.length,
                    usage: plans.planUsage(state.ledger.encumbrances, plan),
                }));
        },
    },
    {
        pattern: /^\/plans\/([^/]+)\/materials$/,
        run: ({ state, actor, ids }) => {
            const plan = plans.planById(state.plans, ids[0]!);
            return planViews.materialsView(state, plan, actor);
        },
    },
    {
        pattern: /^\/plans\/([^/]+)$/,
        run: ({ state, actor, now, ids }) => {
            const plan = plans.planById(state.plans, ids[0]!);
            return planViews.planView(state, plan, actor, now);
        },
    },
];
