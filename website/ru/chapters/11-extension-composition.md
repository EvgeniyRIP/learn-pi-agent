---
title: "Глава 11: Extension Composition"
description: "В Главе 10 Extension уже научился:"
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/11-extension-composition"}]]
---
# Глава 11: Extension Composition

В Главе 10 Extension уже научился:

```text
register Tool
register Command
listen Agent Event
intercept Tool Call
transform Context
```

По отдельности ни один из этих интерфейсов не сложен.

По-настоящему проверить стоит другое.

Что делать, если требования начинают менять сам способ работы Agent, например:

```text
опасным командам нужна проверка прав

в Plan Mode можно только анализировать, но не изменять

главный Agent может передать задачу другому Agent
```

Должны ли такие возможности и дальше попадать в Agent Core?

Начнём с самой маленькой из них.

## Permission Gate

Допустим, у Agent уже есть обычный Tool `bash`:

```text
bash("ls -la")
bash("rm -rf /tmp/demo")
```

Если вписать проверку прав прямо в `bash.execute()`:

```ts
if (isDangerous(command)) {
  return deny();
}
```

то `bash` начинает отвечать одновременно за то,

```text
как выполнить команду
```

и за то,

```text
что разрешено выполнять в текущем окружении
```

Второе обычно не тот вопрос, который Tool может решить сам.

В разных средах выполнения могут действовать разные политики:

```text
просто запретить

показать окно подтверждения

разрешать только белый список

мы уже в изолированном окружении — выполнять сразу
```

В Главе 10 уже есть перехват `tool_call` (interception).

Permission Extension достаточно проверить аргументы `bash`:

```ts
export default function permissionGate(
  pi: ExtensionAPI,
): void {
  pi.on("tool_call", async (event) => {
    if (event.toolCall.name !== "bash") {
      return;
    }

    const command =
      (event.args as { command?: string })
        .command ?? "";

    const verdict =
      decidePermission(command);

    if (verdict.block) {
      return {
        block: true,
        reason: verdict.reason,
      };
    }
  });
}
```

Если вызов разрешён, исходный Tool Runtime продолжает выполнение как обычно.

Если block:

```text
assistant
    ↓
toolCall: bash(...)
    ↓
Permission Extension
    ↓
block
    ↓
ToolResult(isError = true)
    ↓
LLM
```

Tool `bash` не обязан знать о существовании Permission Extension.

В Agent Loop тоже не появилось ничего вроде:

```ts
if (permissionMode) {
  ...
}
```

Отклонённый вызов в итоге всё так же возвращается к модели по семантике ошибок из Главы 03.

Permission Gate изменил лишь один Tool Call.

С Plan Mode будет посложнее.

## Plan Mode

После входа в Plan Mode мы хотим, чтобы Agent постоянно соблюдал набор ограничений:

```text
write / edit временно недоступны

bash разрешает только команды на чтение

модель знает, что сейчас нужно сначала анализировать и составить план
```

Если вписать эту логику прямо в Agent Runtime, легко получить что-то вроде:

```ts
if (mode === "plan") {
  tools = planTools;
  systemPrompt += PLAN_MODE_PROMPT;
  blockWriteCommands();
}
```

С этого момента Agent Core сам начинает знать про

```text
plan mode
```

Но в Главе 10 уже есть несколько seam (швов — точек, где система допускает подключение), которые можно комбинировать.

Самому Plan Mode нужно лишь хранить состояние:

```ts
let enabled = false;

let toolsBeforePlanMode: string[] = [];
```

При входе в `/plan` сначала сохраняем текущий набор Tool:

```text
current active tools
        ↓
save
```

Затем переключаемся на Tool, разрешённые в Plan Mode:

```text
remove write
remove edit
remove other mutation tools
        ↓
setActiveTools(plan-safe tools)
```

При выходе — восстанавливаем:

```text
setActiveTools(toolsBeforePlanMode)
```

Восстанавливать здесь нельзя жёстко зашитый набор

```text
NORMAL_TOOLS
```

потому что до входа в Plan Mode другие Extension могли уже изменить active tools.

Например:

```text
Extension A добавил tool-x

Extension B скрыл tool-y

затем вход в Plan Mode
```

Если при выходе просто вернуть какой-то фиксированный набор по умолчанию, состояние, выставленное предыдущими расширениями, будет затёрто вместе с ним.

Поэтому нужно сохранить и затем восстановить именно те active tools, которые реально были до входа в Plan Mode.

`setActiveTools()` к тому же должен действительно применяться к Agent, который выполняется прямо сейчас.

Следующий LLM call использует тот набор Tool, который Agent держит в этот момент.

Так что путь выглядит так:

```text
Plan Mode Extension
        ↓
setActiveTools(...)
        ↓
Extension Runtime
        ↓
running Agent tools
        ↓
next LLM call
```

Пересоздавать Agent не нужно.

### То же состояние продолжает управлять bash

В Plan Mode нельзя просто целиком убрать `bash`.

Эти команды по-прежнему очень полезны:

```text
pwd
ls
cat
grep
```

А вот эти, возможно, придётся запретить:

```text
rm
mv
sudo
chmod
output redirection
```

Поэтому тот же самый

```ts
enabled
```

может управлять и перехватом `tool_call`.

Когда Plan Mode включён:

```text
bash(command)
    ↓
check readonly policy
    ↓
allow / block
```

Seam, который уже использовал Permission Gate, здесь переиспользуется снова.

### Модель тоже должна знать, что сейчас Plan Mode

Одной смены набора Tool недостаточно.

Модели нужно знать:

```text
текущую задачу сначала проанализировать
сначала составить план
пока не пытаться изменять файлы
```

В Главе 10 уже можно регистрировать `context` handler:

```ts
pi.on("context", async (event) => {
  if (!enabled) {
    return event.messages;
  }

  return [
    ...event.messages,
    createPlanModeMessage(),
  ];
});
```

В итоге одно и то же состояние

```text
enabled
```

одновременно влияет на:

```text
active tools

bash policy

LLM context
```

Каждое из этих изменений попадает в одно из трёх мест, которые уже существовали раньше:

```text
setActiveTools

tool_call

context
```

В самом Agent Loop ветки для Plan Mode не появилось.

Полный пример Plan Mode в Pi обрабатывает ещё больше деталей уровня продукта: восстановление Session, `before_agent_start`, горячие клавиши, состояние UI и список задач.

Копировать всё это в эту главу не нужно.

Здесь важно сначала зафиксировать более базовый факт:

```text
долгоживущий mode
может хранить состояние внутри самого Extension
и менять текущий Agent через уже существующие seam.
```

Сделаем ещё шаг вперёд.

## Subagent

Если главный Agent хочет передать отдельную задачу другому Agent, очень легко сразу добавить в Parent Loop:

```ts
if (needsSubagent) {
  runChildAgent();
}
```

Тогда Parent Runtime отныне должен знать про:

```text
child agent
delegation
child session
child lifecycle
```

Пример Subagent в Pi со стороны Parent выглядит гораздо проще.

Он регистрирует обычный Tool:

```text
subagent
```

Parent по-прежнему идёт только по пути:

```text
Parent Agent
    ↓
toolCall: subagent
    ↓
Tool Runtime
    ↓
child execution
    ↓
ToolResult
    ↓
Parent Agent continues
```

Новых путей управления в Parent Loop добавлять не нужно.

Реализация в этой главе может создавать независимые Agent и Session прямо внутри Tool `subagent`:

```ts
const subSession =
  new TreeSession();

const subAgent =
  new Agent({
    systemPrompt,
    tools,
    llm,
    config: { model },
  });
```

У Child есть свои собственные:

```text
messages
tools
systemPrompt
session
```

Всё, что возникает внутри него:

```text
assistant
toolCall
toolResult
```

относится к собственному запуску Child.

В Parent history остаётся только:

```text
assistant
    ↓
subagent Tool Call
    ↓
ToolResult: child final answer
    ↓
assistant continues
```

Если Child завершится ошибкой, Tool `subagent` может просто выбросить исключение.

Tool Runtime из Главы 03 превратит его в:

```text
ToolResult(isError = true)
```

Для Parent внутренний сбой Child Runtime в итоге всё равно выглядит как обычный Tool execution failure.

### Параллельность тоже не требует нового дизайна

Поскольку `subagent` в конечном счёте остаётся Tool, если модель в одном turn выдаст:

```text
subagent(task A)
subagent(task B)
```

batch execution из Главы 04 сразу их подхватит.

Два Child, каждый со своим состоянием Agent и своей Session, выполняются одновременно.

Parent не нужно заводить дополнительно какой-нибудь

```text
Subagent Scheduler
```

Официальный пример Subagent в Pi изолирует выполнение ещё строже: он запускает отдельный процесс `pi`.

В этой главе используется Agent внутри того же процесса, так что способ запуска другой.

Граница со стороны Parent при этом не меняется:

```text
task
 ↓
child execution
 ↓
final ToolResult
```

Parent интересует только итоговый Tool Result.

## Три примера в итоге сводятся к одному набору seam

Теперь посмотрим на эти три возможности ещё раз.

Permission Gate:

```text
tool_call
    ↓
allow / block
```

Plan Mode:

```text
state
 ├─ setActiveTools
 ├─ tool_call
 └─ context
```

Subagent:

```text
registerTool("subagent")
    ↓
Tool Runtime
    ↓
child execution
    ↓
ToolResult
```

Масштаб того, как они меняют Agent, постепенно растёт.

Но реализация каждой в итоге опирается на механизмы, которые уже существовали:

```text
Permission
→ Tool interception

Plan Mode
→ active tools
→ Context interception
→ Tool interception

Subagent
→ Tool registration
→ Tool Runtime
→ parallel batch
```

К этому моменту в Agent Core по-прежнему не добавилось:

```text
permission
planMode
subagent
```

Именно здесь, в этой главе, ценность Extension Runtime впервые становится по-настоящему видна.

API из Главы 10 по отдельности — всего лишь интерфейсы регистрации.

В комбинации они уже способны выражать функции, которые надолго меняют поведение Agent.

В README Pi такие вещи, как permission popup, plan mode и sub-agent, намеренно оставлены за пределами рабочего процесса по умолчанию.

У этих функций нет единственно правильной продуктовой формы.

Разные Harness могут использовать один и тот же набор Core primitive и собирать из них собственные реализации.

Запуск:

```bash
npm run demo
```

Можно по отдельности понаблюдать:

```text
dangerous bash
→ Permission Gate block
→ error ToolResult
```

После входа в `/plan`:

```text
active tools changed

bash readonly policy enabled

Plan Mode context injected
```

При выходе восстанавливается набор Tool, который был до входа в режим.

Когда Parent вызывает `subagent`:

```text
Parent
→ subagent Tool
→ independent Child
→ ToolResult
→ Parent continues
```

Внутренние сообщения Child не смешиваются с Parent Session.

К этому моменту Extension Runtime — уже не просто «пара плагинов для Harness».

Из него можно собрать полноценное поведение Agent, а сам Agent Loop при этом сохраняет прежнюю форму.

Остаётся последний вопрос.

Когда

```text
read
write
edit
grep
bash

Workspace

Session
Compaction

Skills
Extensions
```

по-настоящему соберутся в один Coding Agent, устоят ли все эти границы?

С этого продолжает Глава 12.
