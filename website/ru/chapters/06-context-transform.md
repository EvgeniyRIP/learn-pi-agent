---
title: "Глава 06: Context Transformation"
description: "Чем дольше длится запуск Agent, тем длиннее становится context.messages."
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/06-context-transform"}]]
---
# Глава 06: Context Transformation

Чем дольше длится запуск Agent, тем длиннее становится `context.messages`.

Например:

```text
U1
A1
Tool1
U2
A2
Tool2
U3
```

Всё это уже произошло.

Позже эти сообщения могут понадобиться, чтобы восстановить Session, разобраться в ходе выполнения или продолжить работу с текущего состояния.

Но при следующем вызове модели вовсе не обязательно отправлять ей всю history.

Самое прямолинейное решение:

```ts
context.messages =
  context.messages.slice(-2);
```

Вход модели действительно стал короче.

Цена тоже очевидна: вместе с ним обрезана и история, которую хранит сам Runtime.

Если мы хотим изменить только то, что модель увидит в этом turn, не стоит заодно переписывать уже случившуюся history.

## Runtime history и LLM input — разные вещи

Прежде чем действительно вызвать модель, Pi берёт текущие messages:

```ts
let messages = context.messages;

if (config.transformContext) {
  messages = await config.transformContext(
    messages,
    signal,
  );
}
```

Дальнейший вызов LLM использует локальную переменную `messages`.

Например:

```ts
transformContext: async (messages) => {
  return messages.slice(-2);
}
```

Допустим, Runtime изначально хранит:

```text
U1
A1
Tool1
U2
A2
Tool2
U3
```

В этом turn модель получит только:

```text
Tool2
U3
```

А `context.messages` по-прежнему:

```text
U1
A1
Tool1
U2
A2
Tool2
U3
```

Когда модель сгенерирует новый Assistant Message, он тоже будет добавлен в эту полную history.

Получается, что здесь есть два набора данных с разным назначением:

```text
context.messages
→ история, которую сейчас хранит Runtime

возвращаемое значение transformContext(...)
→ вход для LLM call в этом turn
```

Им совсем не обязательно всегда совпадать.

Эта обработка происходит на границе LLM call (LLM call boundary).

В Главе 00 на этой же границе уже решалась другая задача:

```text
Agent Message
    ↓
Provider Message
```

Теперь порядок вызовов выглядит так:

```text
Runtime history
      ↓
transformContext()
      ↓
current LLM context
      ↓
convertToLlm()
      ↓
Provider messages
```

На этапе `transformContext()` сообщение `toolResult` всё ещё остаётся Agent Message.

Только попав в `convertToLlm()`, оно превращается в представление конкретного Provider: `tool_result` у Anthropic, `function_call_output` у OpenAI и т. д.

Поэтому Context policy и Provider protocol останавливаются на двух разных границах.

## `transformContext()` не владеет history

Здесь есть место, где легко ошибиться.

Pi передаёт в `transformContext()` ссылку на исходный массив `context.messages`.

Поэтому:

```ts
transformContext: async (messages) => {
  return messages.slice(-2);
}
```

не изменит исходную history, потому что `slice()` возвращает новый массив.

А вот:

```ts
transformContext: async (messages) => {
  messages.splice(0, 3);
  return messages;
}
```

напрямую изменит `context.messages`.

Pi не копирует и не замораживает (freeze) этот массив перед вызовом Hook.

Поэтому на самом деле здесь гарантируется лишь следующее:

> Runtime не станет автоматически подменять `context.messages` только потому, что `transformContext()` вернул новый набор messages.

Если Hook сам изменит входные данные на месте, он всё равно сможет повлиять на Runtime history.

Если цель — лишь сформировать вход модели для этого turn, нужно возвращать новый массив.

Есть и ещё одна проблема, которую `slice(-n)` не должен заслонять.

Между сообщениями могут существовать протокольные связи:

```text
assistant(toolCall)
toolResult
```

Если окно случайно начнётся с `toolResult`:

```text
toolResult
user
assistant
```

то контекст, который в итоге уйдёт в Provider, может уже потерять корректное соответствие Tool Call / Tool Result.

Поэтому:

```ts
messages.slice(-n)
```

годится только для демонстрации того, что «Runtime history и текущий LLM context могут различаться».

Настоящая стратегия работы с Context должна понимать границы сообщений.

## Почему бы не поручить стратегию Context самому Loop

Обработка Context легко обрастает всё новыми правилами.

Кто-то хочет оставить только несколько последних turn:

```ts
return messages.slice(-n);
```

Кому-то нужно отфильтровать внутренние сообщения.

Кто-то хочет перед вызовом модели временно добавить сведения о проекте.

Длинным сессиям может понадобиться Compaction.

Все эти стратегии срабатывают в одном и том же месте:

```text
Runtime уже владеет history
        ↓
готовимся вызвать LLM
```

Но сами стратегии нестабильны.

Если Agent Loop начнёт сам разбираться в:

```text
sliding window
summary
project context
message filtering
compaction
```

то с каждой новой Context policy придётся снова менять Loop.

Pi оставляет здесь лишь точку вмешательства:

```ts
transformContext(messages)
```

А что именно удалить, что добавить и сколько оставить в этом turn — решает вызывающая сторона.

Здесь уже начинает проявляться то, как Pi выбирает границы Core.

Loop должен знать, что «перед вызовом модели можно подготовить Context».

Ему не нужно знать, «как именно Context следует готовить».

Когда дело дойдёт до настоящего Compaction длинных сессий, мы снова столкнёмся с этой границей.

## После окончания Turn есть ещё один способ изменений

`transformContext()` меняет только представление для текущего LLM call.

Если же в следующем turn самому Runtime нужно перейти к другому состоянию, у Pi есть ещё одна точка входа:

```ts
prepareNextTurn
```

Она может вернуть:

```ts
return {
  context: nextContext,
  model: nextModel,
};
```

И Runtime действительно обновится:

```ts
currentContext =
  nextTurn.context ?? currentContext;
```

Начиная со следующего turn, Steering, вызов модели и Tool execution будут опираться на новый `currentContext`.

Таким образом, эти два Hook решают задачи разного уровня.

`transformContext()`:

```text
текущая Runtime history
        ↓
что модель увидит в этом turn
```

`prepareNextTurn()`:

```text
текущий turn завершён
        ↓
с какого состояния Runtime продолжит в следующем turn
```

Первый лишь формирует представление для одного вызова.

Второй может по-настоящему заменить Runtime state.

После завершения turn Pi выполняет шаги в таком порядке:

```text
turn_end
prepareNextTurn
shouldStopAfterTurn
getSteeringMessages
```

То есть сначала обновляется состояние для следующего turn, а уже потом решается, продолжать ли run.

Если:

```ts
shouldStopAfterTurn(...) === true
```

текущий run сразу завершается, и Steering или Follow-up больше не читаются.

Иначе управление возвращается к логике обработки сообщений из Главы 05.

Запуск:

```bash
npm run demo
```

Вы увидите:

```text
Runtime history: 3 messages
LLM input:       1 message
```

Старые сообщения, которых модель не увидела, по-прежнему остаются в Runtime history.

К этому моменту Agent уже начинает различать:

```text
что произошло
```

и:

```text
что модели нужно увидеть в этом turn
```

Но `context.messages` всё ещё остаётся линейным массивом.

Если после окончания run нужно восстановить старую сессию или ответвить новый путь выполнения от какой-то записи в истории, одного этого массива уже недостаточно.

Глава 07 продолжает именно с этого вопроса.
