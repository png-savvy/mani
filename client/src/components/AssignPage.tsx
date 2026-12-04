import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api';
import { useApp } from '../store';
import { fmtDateTime, fmtMonth, money } from '../format';
import { MoneyField } from './ui';
import type { BudgetMonth } from '../types';
import { currentMonth, isValidMonth } from '../../../shared/util';

interface Plan {
  income: number;
  effective: Record<number, number>;
  total: number;
}

/**
 * Assign money for one month. Every category starts at its Monthly Plan amount (or what it already has, if that is
 * more); the amounts can be changed here for this month only, and nothing is assigned until it is approved.
 * The saved Monthly Plan is never changed from this page.
 */
export default function AssignPage() {
  const { data, run, toast } = useApp();
  const params = useParams();
  const navigate = useNavigate();
  const month = isValidMonth(params.month) ? params.month : currentMonth();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [view, setView] = useState<BudgetMonth | null>(null);
  /** Only the amounts the user changed; everything else follows the starting amount. */
  const [edits, setEdits] = useState<Record<number, number>>({});
  /**
   * Categories set to "End at": the balance the category should have once this is approved. The amount to assign is
   * worked out from what the category has right now, whether that is more, less or below zero.
   */
  const [targets, setTargets] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState(false);
  // Latest entries, so Approve sends what's on screen even if a field commits on the same tap.
  const latest = useRef({ edits, targets });
  latest.current = { edits, targets };

  useEffect(() => {
    setPlan(null);
    setView(null);
    setEdits({});
    setTargets({});
    Promise.all([api.get<Plan>('/plan'), api.get<BudgetMonth>(`/budget/${month}`)])
      .then(([p, v]) => {
        setPlan(p);
        setView(v);
      })
      .catch((e) => toast(e.message, 'error'));
  }, [month, toast]);

  const groups = useMemo(
    () =>
      data.groups
        .filter((g) => g.system !== 'internal' && !g.hidden && (data.settings.showCcPayments || g.system !== 'credit_card_payments'))
        .map((g) => ({ ...g, categories: data.categories.filter((c) => c.groupId === g.id && !c.hidden && c.kind !== 'income') }))
        .filter((g) => g.categories.length > 0),
    [data.groups, data.categories, data.settings.showCcPayments],
  );
  const [current, balance] = useMemo(() => {
    const assigned = new Map<number, number>();
    const available = new Map<number, number>();
    for (const c of view?.groups.flatMap((g) => g.categories) ?? []) {
      assigned.set(c.id, c.assigned);
      available.set(c.id, c.available);
    }
    return [assigned, available];
  }, [view]);

  if (!plan || !view) return <div className="page"><div className="spinner" /></div>;

  const ids = groups.flatMap((g) => g.categories.map((c) => c.id));
  const now = (id: number) => current.get(id) ?? 0;
  const planned = (id: number) => plan.effective[id] ?? 0;
  /** Where each amount starts: the plan, without lowering anything already assigned. */
  const start = (id: number) => Math.max(now(id), planned(id));
  const has = (id: number) => balance.get(id) ?? 0;
  /** What must be assigned for the category to end at `target`. Assigned can't go below zero. */
  const toReach = (id: number, target: number) => Math.max(0, now(id) + target - has(id));
  const amountFor = (id: number, e: Record<number, number>, t: Record<number, number>) =>
    t[id] !== undefined ? toReach(id, t[id]) : (e[id] ?? start(id));
  const value = (id: number) => amountFor(id, edits, targets);
  const dropTarget = (id: number) => setTargets(({ [id]: _old, ...rest }) => rest);
  const setValue = (id: number, cents: number) => {
    dropTarget(id);
    setEdits(({ [id]: _old, ...rest }) => (cents === start(id) ? rest : { ...rest, [id]: cents }));
  };
  const setTarget = (id: number, cents: number) => setTargets((t) => ({ ...t, [id]: cents }));
  /** Switch a category between typing the amount to assign and typing the balance to end at, keeping the same money. */
  const setEndAt = (id: number, on: boolean) => {
    if (on === (targets[id] !== undefined)) return;
    if (on) setTarget(id, has(id) + value(id) - now(id));
    else setValue(id, value(id));
  };

  const added = ids.reduce((s, id) => s + value(id) - now(id), 0);
  const total = ids.reduce((s, id) => s + value(id), 0);
  // The tracker counts against the monthly income from the Monthly Plan, not against Ready to Assign.
  const income = plan.income;
  const left = income - total;
  const over = income > 0 && left < 0;
  const changes = ids.filter((id) => value(id) !== now(id)).length;
  const edited = Object.keys(edits).length + Object.keys(targets).length;
  const past = !view.plan.canApply;

  const approve = async () => {
    const { edits: e, targets: t } = latest.current;
    const amounts = Object.fromEntries(ids.map((id) => [id, amountFor(id, e, t)]));
    setBusy(true);
    const r = await run(() => api.post<{ changed: number; added: number }>(`/plan/apply/${month}`, { again: true, amounts }));
    setBusy(false);
    if (r) {
      toast(
        r.changed === 0
          ? `${fmtMonth(month)} marked as assigned`
          : `Assigned ${money(r.added)} for ${fmtMonth(month)} (${r.changed} categor${r.changed === 1 ? 'y' : 'ies'})`,
        'success',
      );
      navigate(`/budget/${month}`);
    }
  };

  return (
    <div className="page plan-page assign-page">
      <header className="page-head">
        <h1>Assign for {fmtMonth(month)}</h1>
        <Link to={`/budget/${month}`} className="btn btn-small btn-ghost">← Budget</Link>
      </header>

      <p className="muted plan-intro">
        Each category starts at its <Link to="/plan">Monthly Plan</Link> amount. Change anything you like for {fmtMonth(month)}, then approve.
        To make a category finish at an exact balance, switch it to <b>End at</b> and type that balance: the amount to assign is worked out
        from what it has now. The bar at the bottom tracks how much of your monthly income is left to assign as you go. Nothing is assigned until you approve, and
        your Monthly Plan stays exactly as it is.
      </p>

      {past && <div className="callout plan-status">{fmtMonth(month)} is in the past. Money can only be assigned this way for this month or a later one.</div>}
      {!past && view.plan.appliedAt && (
        <div className="callout plan-status">
          Already assigned for {fmtMonth(month)} on {fmtDateTime(view.plan.appliedAt)}. Approving again sets the amounts shown below.
        </div>
      )}
      {!past && plan.total === 0 && (
        <div className="callout plan-status">
          Your Monthly Plan is empty, so there are no starting amounts. <Link to="/plan">Set it up</Link>, or just type amounts below.
        </div>
      )}

      <section className="card plan-list">
        <div className="card-head">
          <h2>Amount per category</h2>
          <button className="btn btn-small btn-ghost" disabled={edited === 0} onClick={() => {
              setEdits({});
              setTargets({});
            }}
          >
            Reset all to plan
          </button>
        </div>
        <div className="assign-row assign-head">
          <span>Category</span>
          <span className="num assign-col">Available now</span>
          <span className="num assign-col">Assigned now</span>
          <span className="num">Assign / End at</span>
        </div>
        {groups.map((g) => (
          <div key={g.id} className="plan-group">
            <div className="plan-row plan-group-row">
              <span>{g.name}</span>
              <span className="num">{money(g.categories.reduce((s, c) => s + value(c.id), 0))}</span>
            </div>
            {g.categories.map((c) => {
              const endAt = targets[c.id] !== undefined;
              const isEdited = endAt || edits[c.id] !== undefined;
              // "End at" can't take money back below zero assigned; say where the category really ends up.
              const short = endAt && has(c.id) + value(c.id) - now(c.id) !== targets[c.id];
              const diff = value(c.id) - now(c.id);
              const change = diff !== 0 && (
                <b className={diff > 0 ? 'assign-up' : 'assign-down'}>
                  {diff > 0 ? '+' : '−'}
                  {money(Math.abs(diff))}
                </b>
              );
              return (
                <div key={c.id} className={`assign-row ${isEdited ? 'is-edited' : ''}`}>
                  <span className="plan-cat">
                    {c.name}
                    <span className="muted small assign-sub">
                      <span className="assign-narrow">
                        <span className={has(c.id) < 0 ? 'assign-down' : ''}>{money(has(c.id))} available</span> · {money(now(c.id))} assigned ·{' '}
                      </span>
                      plan {money(planned(c.id))}
                      {isEdited && (
                        <>
                          {' · '}
                          <button className="linklike small" title={`Back to assigning ${money(start(c.id))}`} onClick={() => setValue(c.id, start(c.id))}>
                            Reset
                          </button>
                        </>
                      )}
                      {change && <span className="assign-narrow"> · {change}</span>}
                      {endAt && (
                        <span className="assign-endnote">
                          {' '}
                          · assigns {money(value(c.id))}
                          {short && <b className="assign-down"> · already has more: ends at {money(has(c.id) + value(c.id) - now(c.id))}</b>}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="num assign-col">
                    <span className={has(c.id) < 0 ? 'assign-down' : ''}>{money(has(c.id))}</span>
                    {change && <span className="small assign-after">{money(has(c.id) + diff)} after</span>}
                  </span>
                  <span className="num assign-col">
                    {money(now(c.id))}
                    {change && <span className="small assign-after">{change}</span>}
                  </span>
                  <span className="assign-entry">
                    <span className="plan-mode assign-mode" role="group" aria-label={`How to set ${c.name}`}>
                      <button className={!endAt ? 'active' : ''} aria-pressed={!endAt} title="Type how much to assign" onClick={() => setEndAt(c.id, false)}>
                        Assign
                      </button>
                      <button
                        className={endAt ? 'active' : ''}
                        aria-pressed={endAt}
                        title="Type the balance this category should end up with; the amount to assign is worked out for you"
                        onClick={() => setEndAt(c.id, true)}
                      >
                        End at
                      </button>
                    </span>
                    {endAt ? (
                      <MoneyField value={targets[c.id]} ariaLabel={`Balance ${c.name} should end at`} onCommit={(v) => setTarget(c.id, v)} />
                    ) : (
                      <MoneyField value={value(c.id)} allowNegative={false} ariaLabel={`Assign to ${c.name} for ${fmtMonth(month)}`} onCommit={(v) => setValue(c.id, v)} />
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        ))}
        <p className="muted small">
          "Available now" is what the category has to spend today, including anything carried over. Hidden categories aren't listed. A category that
          already has more assigned than its plan keeps that amount unless you lower it here.
        </p>
      </section>

      <div className={`plan-footer ${over ? 'is-over' : ''}`}>
        <div className="plan-totals">
          {income > 0 ? (
            <>
              <span>
                Assigned <b>{money(total)}</b> of <b>{money(income)}</b> monthly income
              </span>
              <span className={over ? 'plan-over' : 'plan-left'}>{over ? `${money(-left)} over your income` : `${money(left)} left to assign`}</span>
            </>
          ) : (
            <>
              <span>
                Assigned <b>{money(total)}</b>
              </span>
              <span className="muted small">
                Enter your monthly income in the <Link to="/plan">Monthly Plan</Link> to see how much is left to assign.
              </span>
            </>
          )}
          {added !== 0 && (
            <span className="muted small">
              {added > 0 ? `${money(added)} more` : `${money(-added)} less`} than is assigned now
            </span>
          )}
        </div>
        <div className="row-gap">
          <Link to={`/budget/${month}`} className="btn btn-ghost">Cancel</Link>
          <button className="btn btn-primary" disabled={busy || past} onClick={approve}>
            {busy ? 'Assigning…' : changes === 0 ? 'Mark as assigned' : 'Approve & assign'}
          </button>
        </div>
      </div>
    </div>
  );
}
