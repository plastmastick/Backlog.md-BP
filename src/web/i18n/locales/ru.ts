import type { TranslationDictionary } from "./en";

export const ru = {
	"common.retry": "Повторить",
	"common.all": "Все",
	"common.assignee": "Исполнитель",
	"common.openId": "Открыть {id}",
	"stats.noTasks": "Нет задач",
	"stats.tabStageDurations": "Длительность этапов и сроки",
	"stageDurations.loading": "Загрузка длительности этапов…",
	"stageDurations.loadFailed": "Не удалось загрузить длительность этапов.",
	"stageDurations.averages": "Средние длительности",
	"stageDurations.allHistory": "Вся наблюдаемая история · календарное время",
	"stageDurations.analyst": "Аналитик",
	"stageDurations.developer": "Разработчик",
	"stageDurations.tester": "Тестировщик",
	"stageDurations.taskMetrics": "Показатели задачи",
	"stageDurations.task": "Задача",
	"stageDurations.searchTask": "Поиск по ID или названию",
	"stageDurations.noMatchingTasks": "Задачи не найдены",
	"stageDurations.clearTask": "Сбросить",
	"stageDurations.description":
		"Здесь видно, сколько календарного времени задачи проводят на этапах и сколько проходит от создания до старта и завершения. В это время входит ожидание, а не только работа.",
	"stageDurations.guide": "Как читать дашборд",
	"stageDurations.guideFilter":
		"Фильтры по ролям меняют только средние. Если задача проходила этап несколько раз, время всех завершённых прохождений складывается. Время текущего этапа показано отдельно и не входит в среднее.",
	"stageDurations.guideTask":
		"Найдите задачу по ID или части названия, чтобы сравнить её показатели со средними. Старт — первый подтверждённый вход в DEV, окончание — последний вход в Done, пока задача остаётся завершённой.",
	"stageDurations.guideHistory":
		"«Нет данных» означает, что показатель не удалось измерить. Измеренный ноль входит в среднее. «Неполная история» означает, что переходы записаны, но начальный этап на момент создания не подтверждён; учтённые задачи с такой историей указаны отдельно.",
	"stageDurations.title": "Длительность этапов",
	"stageDurations.noData": "Нет данных",
	"stageDurations.underMinute": "< 1 мин",
	"stageDurations.minutes": "{minutes} мин",
	"stageDurations.hours": "{hours} ч",
	"stageDurations.hoursAndMinutes": "{hours} ч {minutes} мин",
	"stageDurations.sample": "Задач: {count}",
	"stageDurations.sampleIncomplete": "Задач: {count} · с неполной историей: {incomplete}",
	"stageDurations.incompleteHistory": "Неполная история",
	"stageDurations.completedStages": "Пройденные этапы",
	"stageDurations.currentStage": "Текущий этап: {status}",
	"stageDurations.ideaToStart": "Идея → старт",
	"stageDurations.ideaToFinish": "Идея → окончание",
} as const satisfies Partial<TranslationDictionary>;
