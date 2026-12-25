---
title: "Глава 02: Agent Runtime"
description: "В Главе 01 вызов по-прежнему выглядит так:"
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/02-agent-runtime"}]]
---
# Глава 02: Agent Runtime

В Главе 01 вызов по-прежнему выглядит так:

```ts
const messages = await agentLoop(...);
```

Пока `agentLoop()` не вернул управление, снаружи неизвестно, до какого шага дошло дело внутри.

Одна задача к этому моменту может уже пройти:

```text
первый вызов LLM
        ↓
    Tool Call
        ↓
 выполнение Tool
        ↓
    Tool Result
        ↓
второй вызов LLM
```

Если какой-то Tool работает секунд десять–двадцать, вызывающая сторона всё это время видит лишь незавершённый Promise.

LLMAdapter из Главы 00 уже непрерывно выдаёт потоковые события:

```text
start
text_delta
text_delta
...
done
```

Глава 01 брала из них только последний `done`.

Теперь нужно сделать наблюдаемым и ход выполнения самого Agent Loop.

## Превращаем ход Loop в события

Самое простое — продолжать добавлять в `agentLoop()` callback'и:

```ts
agentLoop({
  onTextDelta(delta) {
    render(delta);
  },
});
```

Пока нужно показывать только текст модели, проблем нет.

Но в Tool-driven Loop есть ещё много других моментов:

```text
начался run

начался turn с вызовом LLM

начала генерироваться assistant message

обновилась message

Tool Result записан в history

turn закончился

весь run закончился
```

Если UI, логированию и Tracing понадобится по своему набору callback'ов, Loop очень скоро начнёт знать, что нужно каждому из этих потребителей.

Pi сводит все такие изменения состояния во время выполнения к единому `AgentEvent`.

В Главе 02 используем только самые базовые виды:

```text
agent_start
agent_end

turn_start
turn_end

message_start
message_update
message_end
```

Запуск, в котором есть Tool Call, порождает примерно такую последовательность:

```text
agent_start

turn_start

message_start(user)
message_end(user)

message_start(assistant)
message_update(assistant)
message_update(assistant)
message_end(assistant)

message_start(toolResult)
message_end(toolResult)

turn_end

turn_start

message_start(assistant)
message_update(assistant)
message_end(assistant)

turn_end

agent_end
```

`turn` соответствует одной итерации Loop.

Когда модель вернула Tool Call, выполнение Tool и соответствующий Tool Result всё ещё относятся к этому же turn. Новый turn начинается только со следующего вызова LLM — после того как результат записан в history.

Сам поток управления не изменился:

```text
LLM
 ↓
assistant
 ↓
tool
 ↓
toolResult
 ↓
LLM
```

Просто несколько моментов, которые раньше были спрятаны внутри функции, теперь попадают в `EventStream`.

Вызывающая сторона может потреблять их напрямую:

```ts
const stream = agentLoop(...);

for await (const event of stream) {
  console.log(event);
}
```

UI, логирование и Tracing видят один и тот же поток событий Runtime. Agent Loop не нужно поддерживать три отдельных способа уведомления.

Когда именно сам Tool начинает выполняться, когда сообщает о прогрессе и когда завершается — в эту главу пока не входит. Глава 03 добавит эти события, когда оформится Tool Runtime.

## `message_update` передаёт текущее состояние сообщения

С `message_start` и `message_end` всё просто.

Проблемы обычно возникают с `message_update`.

Допустим, модель по очереди генерирует:

```text
"12"
" + 30"
" = 42"
```

Один из вариантов — отдавать наружу только сырые delta:

```text
message_update("12")
message_update(" + 30")
message_update(" = 42")
```

Тогда потребителю придётся самому поддерживать:

```ts
text += delta;
```

Пока речь только о тексте, это ещё несложно.

Но в Assistant Message одновременно может появиться и Tool Call:

```text
assistant
├── text
└── toolCall
    ├── name
    └── arguments
```

Аргументы Tool Call тоже могут быть ещё в процессе генерации.

Если Runtime выбрасывает наружу только фрагменты символов, каждому потребителю придётся заново собирать, «как эта Assistant Message выглядит прямо сейчас».

LLM stream в Pi и так передаёт в событии текущую `partial` Assistant Message.

Получив обновление, Runtime просто заменяет генерирующуюся assistant в context самой свежей partial:

```ts
partialMessage = event.partial;

context.messages[
  context.messages.length - 1
] = partialMessage;
```

А затем отправляет текущее состояние наружу:

```ts
await emit({
  type: "message_update",
  message: { ...partialMessage },
  assistantMessageEvent: event,
});
```

Поэтому потребитель получает:

```text
message_update
└── "12"

message_update
└── "12 + 30"

message_update
└── "12 + 30 = 42"
```

а не три зависящих друг от друга символьных приращения.

Даже если пропустить одно промежуточное обновление, это не испортит последующее состояние: следующее событие всё равно несёт текущую полную partial.

Tool Call, который ещё только формируется, обрабатывается точно так же.

Здесь есть ещё одна граница — на этот раз по части выполнения.

Наличие Tool Call в Assistant Message ещё не означает, что его можно выполнять.

Если модель оборвалась на середине из-за token limit:

```text
write_file({
  path: "config.json",
  content: "...
```

в Runtime уже может оказаться незавершённый Tool Call.

Pi смотрит на `stopReason` у Assistant Message.

Если генерация завершилась нормально или штатно выдала Tool Call, всё идёт как раньше.

Если это:

```text
error
aborted
```

текущий run сразу завершается.

Если это:

```text
length
```

уже сгенерированные Tool Call не выполняются, а превращаются в неуспешные Tool Result:

```text
assistant
stopReason = length
      ↓
Tool Call не выполняется
      ↓
toolResult(isError = true)
      ↓
history
      ↓
LLM в следующем turn
```

В следующем turn модель может, исходя из причины сбоя, заново сгенерировать вызов целиком.

Runtime может хранить partial Assistant Message, которая ещё не завершилась штатно; но реально выполнять Tool Call можно только тогда, когда это сообщение завершилось в исполнимом состоянии.

## `agent_end` подводит черту под запуском

Теперь `agentLoop()` возвращает `EventStream`.

При создании stream событие `agent_end` назначается событием завершения:

```ts
const stream = new EventStream<AgentEvent, Message[]>(
  (event) => event.type === "agent_end",
  (event) =>
    event.type === "agent_end"
      ? event.messages
      : [],
);
```

Благодаря этому один и тот же запуск можно потреблять двумя способами.

Непрерывно читать события:

```ts
for await (const event of stream) {
  // render / logging / tracing
}
```

Или просто дождаться итогового результата:

```ts
const messages = await stream.result();
```

После отправки `agent_end` поток событий завершается, а `result()` возвращает сообщения, созданные за этот run.

Это не полная history.

Допустим, до входа в Loop уже были:

```text
A
B
```

За этот запуск добавились:

```text
C  user
D  assistant
E  toolResult
F  assistant
```

В итоге возвращается:

```text
C
D
E
F
```

Исходные `A B` по-прежнему остаются у вызывающей стороны.

Agent Loop сообщает только о том, что появилось за этот run. Как потом сохранять и восстанавливать полную историю — пока не забота этого слоя.

Agent Runtime в Pi работает по той же границе: во время выполнения Loop непрерывно выдаёт `AgentEvent`, а в конце через `agent_end` возвращает сообщения, добавленные за этот запуск.

Запуск:

```bash
npm run demo
```

Вы увидите примерно следующее:

```text
== agent_start

-- turn_start

   user: Сколько будет 12 + 30?

   assistant: calculator(...)

   toolResult: 42

-- turn_end

-- turn_start

   assistant: 12
   assistant: 12 + 30
   assistant: 12 + 30 = 42

-- turn_end

== agent_end
```

Tool Loop из Главы 01 никуда не делся.

Просто теперь снаружи видно, чем он занят.

Однако само выполнение Tool — всё ещё одна строка:

```ts
await tool.execute(...)
```

Когда проверять аргументы, можно ли перехватить вызов до выполнения, как долгоиграющему Tool сообщать о прогрессе — все эти вопросы пока остаются внутри.

С этого вопроса и начинается Глава 03.
