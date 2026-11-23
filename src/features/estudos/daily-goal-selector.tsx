import { BLOCK_MINUTES, DAILY_GOAL_BLOCKS, dailyGoalTotalMinutes, type BlockMinutes } from "./daily-goal";
import type { DailyGoalSelection } from "./daily-goal-selection";

interface Props {
  selection: DailyGoalSelection;
  disabled: boolean;
  saving: boolean;
  error: string;
  onSelect: (minutes: BlockMinutes) => void;
}

export function DailyGoalSelector({ selection, disabled, saving, error, onSelect }: Props) {
  const { goal } = selection;
  return (
    <div className="mt-4">
      <fieldset disabled={disabled || !goal || goal.locked} aria-describedby="goal-status">
        <legend className="text-sm font-medium">Duração de cada bloco</legend>
        <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-5">
          {BLOCK_MINUTES.map(minutes => {
            const selected = goal?.blockMinutes === minutes;
            return (
              <button key={minutes} type="button" aria-pressed={selected} aria-label={`${minutes} minutos`}
                className={`min-h-11 rounded-lg border px-1 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-900 disabled:cursor-not-allowed ${selected
                  ? "border-emerald-900 bg-emerald-900 text-white"
                  : "border-stone-200 text-stone-700 enabled:hover:bg-emerald-50 disabled:opacity-50"}`}
                onClick={() => onSelect(minutes)}>{minutes} min</button>
            );
          })}
        </div>
      </fieldset>
      {goal && <dl className="mt-4 grid gap-1 text-sm text-stone-600">
        <div className="flex justify-between gap-2"><dt>Duração de cada bloco</dt><dd className="font-semibold">{goal.blockMinutes} minutos</dd></div>
        <div className="flex justify-between gap-2"><dt>Blocos diários</dt><dd className="font-semibold">{DAILY_GOAL_BLOCKS}</dd></div>
        <div className="flex justify-between gap-2"><dt>Meta diária</dt><dd className="font-semibold">{dailyGoalTotalMinutes(goal.blockMinutes)} minutos</dd></div>
      </dl>}
      <p id="goal-status" className="mt-3 text-sm text-stone-600" role="status">
        {saving ? "Salvando duração…" : goal
          ? goal.locked ? "Meta bloqueada para hoje."
            : selection.source === "default" ? "Duração padrão. Você pode escolher a meta de hoje."
            : selection.source === "history" ? "A duração de hoje segue os blocos já salvos."
            : "Duração salva. Você pode alterá-la antes de iniciar."
          : "Duração indisponível."}
      </p>
      {(!goal || error) && <p className="mt-2 text-sm text-amber-900" role="alert">{!goal ? selection.error : error}</p>}
    </div>
  );
}
