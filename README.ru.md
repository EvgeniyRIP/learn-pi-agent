# learn-pi-agent

[简体中文](./README.md) | [English](./README.en.md) | Русский

Учебный проект, в котором Agent Harness из [Pi](https://github.com/earendil-works/pi) разбирается на части и собирается заново с нуля.

Pi — минималистичный и легко расширяемый Coding Agent Harness: он не навязывает готовых сценариев работы, а нужные возможности пользователь собирает сам. Проект начинается с одного вызова LLM и шаг за шагом реализует Tool Calling, Runtime, Context, Session, Compaction, Skills и Extensions, а в конце собирает из них работающий Coding Agent.

📖 [Документация онлайн](https://yiz-hhh.github.io/learn-pi-agent/ru/)

## Почему Pi

Pi не пытается встроить в продукт по умолчанию все привычные сценарии Coding Agent. MCP, Subagent, Permission Popup, Plan Mode, Todo, Background Bash — ничего из этого не встроено напрямую; когда нужно, их можно собрать из CLI, Skills, Extensions или сторонних пакетов (Package).

Такой компромисс делает Pi удобным материалом для изучения Agent Harness: ключевые механизмы в нём реализованы достаточно полно и при этом не обёрнуты в конкретные сценарии. Проект идёт по исходному коду и заново реализует эти механизмы, чтобы ясно увидеть, как они работают и куда в итоге уходит сложность.

## Главы

| Глава | Тема |
| --- | --- |
| [00 · Minimal LLM Call](./chapters/00-minimal-llm-call/README.ru.md) | Вызов LLM и Provider Boundary |
| [01 · Tool-driven Agent](./chapters/01-tool-driven-agent/README.ru.md) | Tool Result и минимальный Agent Loop |
| [02 · Agent Runtime](./chapters/02-agent-runtime/README.ru.md) | Turn, EventStream и потоковое выполнение |
| [03 · Tool Runtime](./chapters/03-tool-runtime/README.ru.md) | Подготовка, валидация, выполнение Tool и нормализация результата |
| [04 · Parallel Tool Execution](./chapters/04-parallel-tools/README.ru.md) | Параллельные Tool, порядок завершения и порядок сообщений |
| [05 · Steering & Follow-up](./chapters/05-steering-followup/README.ru.md) | Новый ввод во время выполнения и Follow-up |
| [06 · Context Transformation](./chapters/06-context-transform/README.ru.md) | Runtime History и Context одного вызова LLM |
| [07 · Session Tree](./chapters/07-session-tree/README.ru.md) | Сохранение Session, ветвление и восстановление |
| [08 · Context Compaction](./chapters/08-context-compaction/README.ru.md) | CompactionEntry и Context Reconstruction |
| [09 · Skills](./chapters/09-skills/README.ru.md) | Skill Discovery и чтение по требованию |
| [10 · Extension Runtime](./chapters/10-extension-runtime/README.ru.md) | Загрузка, регистрация и выполнение Extension |
| [11 · Extension Composition](./chapters/11-extension-composition/README.ru.md) | Permission Gate, Plan Mode и Subagent |
| [12 · Coding Agent](./chapters/12-coding-agent/README.ru.md) | Coding Tools и финальная сборка |

Главы идут по порядку: каждая продолжает с вопроса, оставленного предыдущей, но при этом сохраняет собственную независимую реализацию и тесты.

## Источник

Проект в основном сверяется с реализацией Agent Core и Coding Agent в [Pi](https://github.com/earendil-works/pi).

## Как начать

Проект использует npm workspaces. Сначала установите зависимости в корне репозитория:

```bash
npm install

# проверка типов и тесты для всех глав
npm run build
npm test
```

Каждую главу можно запускать и отдельно:

```bash
cd chapters/01-tool-driven-agent

npm run build
npm test
```

Локальный запуск сайта документации:

```bash
cd website
npm install
npm run docs:dev
```

Русская версия сайта открывается по адресу `/learn-pi-agent/ru/`.

## Структура репозитория

```text
learn-pi-agent/
├── chapters/
│   ├── 00-minimal-llm-call/
│   │   ├── README.md      # оригинал (中文)
│   │   └── README.ru.md   # русский перевод
│   ├── ...
│   └── 12-coding-agent/
├── website/
│   ├── chapters/          # страницы, сгенерированные из README.md
│   └── ru/chapters/       # страницы, сгенерированные из README.ru.md
├── README.md
├── README.en.md
└── README.ru.md
```

## Лицензия

[MIT](./LICENSE)
