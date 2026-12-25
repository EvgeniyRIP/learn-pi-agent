---
title: "Глава 01: Tool-driven Agent"
description: "Пользователь спрашивает:"
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/01-tool-driven-agent"}]]
---
# Глава 01: Tool-driven Agent

Пользователь спрашивает:

> Сколько будет 12 + 30?

Если модель сразу ответит текстом, всё закончится одним вызовом LLM.

Но теперь дадим модели Tool `calculator`.

Первым ответом модели может оказаться не готовый ответ, а вот что:

```text
assistant
└── calculator({ a: 12, b: 30 })
```

Программа выполняет инструмент и получает:

```text
42
```

Задача на этом ещё не решена.

`42` существует только на стороне программы. Модель знает лишь то, что только что запросила `calculator`, но понятия не имеет, что инструмент на самом деле вернул.

Чтобы модель могла продолжить ответ, этот результат должен попасть в историю сообщений, а затем модель нужно вызвать ещё раз:

```text
user
assistant(toolCall: calculator)
toolResult("42")
        ↓
       LLM
        ↓
assistant("12 + 30 = 42")
```

Если на следующем шаге модель запросит другой Tool, всё повторится.

## Tool Result превращает один вызов в цикл

Если просто записать этот процесс в коде, управляющая логика получится совсем короткой:

```ts
let hasMoreToolCalls = true;

while (hasMoreToolCalls) {
  const assistantMessage = await callLlm(messages);
  messages.push(assistantMessage);

  hasMoreToolCalls = false;

  for (const toolCall of assistantMessage.toolCalls ?? []) {
    const result = await executeToolCall(toolCall);
    messages.push(result);
    hasMoreToolCalls = true;
  }
}
```

Если модель не запросила Tool, её ответ на этой итерации и есть окончательный результат.

Если запросила — выполняем Tool, дописываем результат в history и снова отдаём модели обновлённую history.

Так многошаговое выполнение само собой вырастает в:

```text
user

assistant
└── toolCall A

toolResult A

assistant
└── toolCall B

toolResult B

assistant
└── final text
```

Loop не нужно заранее знать, сколько шагов сделает модель, и не нужно заранее расписывать жёсткий Workflow.

Каждая итерация обрабатывает только то, что уже произошло:

```text
вызвать модель
   ↓
выполнить Tool Call этой итерации
   ↓
записать результаты в history
   ↓
снова вызвать модель
```

Что делать дальше, по-прежнему решает модель на основе новых сообщений.

В Главе 00 интерфейс LLM уже был определён как потоковый, поэтому настоящий `agentLoop()` перебирает события, но в этой главе берёт только итоговый `done`:

```ts
let hasMoreToolCalls = true;

while (hasMoreToolCalls) {
  let assistantMessage;

  for await (const event of llm.complete({
    model,
    systemPrompt,
    messages: context.messages,
    tools: context.tools,
  })) {
    if (event.type === "done") {
      assistantMessage = event.partial;
      break;
    }
  }

  if (!assistantMessage) {
    throw new Error("LLM stream ended without a done event");
  }

  context.messages.push(assistantMessage);
  hasMoreToolCalls = false;

  for (const toolCall of assistantMessage.toolCalls ?? []) {
    const result = await executeToolCall(context, toolCall);
    context.messages.push(result);
    hasMoreToolCalls = true;
  }
}
```

Здесь в history пишется дважды:

```ts
context.messages.push(assistantMessage);
```

фиксирует, что модель только что запросила.

А затем:

```ts
context.messages.push(result);
```

фиксирует, что произошло после выполнения этого запроса.

Только когда следующий вызов модели видит и то и другое, она может сопоставить Tool Call с его Tool Result.

## Ошибки инструмента тоже должны возвращаться модели

Успешный Tool Call прост:

```text
calculator({ a: 12, b: 30 })
        ↓
       42
        ↓
toolResult("42")
```

Но Tool может и не существовать:

```text
assistant
└── weather(...)
```

Или выбросить исключение во время выполнения:

```text
database_query(...)
        ↓
throw Error("connection timeout")
```

Если в этом месте просто дать исключению завершить весь Loop, последним сообщением, которое увидела модель, так и останется её собственный Tool Call.

Она не узнает, почему инструмент не вернул результат, и не получит шанса попробовать по-другому с учётом причины сбоя.

Поэтому в этой главе мы делаем совсем небольшую вещь: ошибки Tool execution тоже превращаются в `toolResult`.

```ts
async function executeToolCall(context, toolCall) {
  const tool = context.tools?.find(
    (t) => t.name === toolCall.name,
  );

  if (!tool) {
    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text: `Tool ${toolCall.name} not found`,
      isError: true,
    };
  }

  try {
    const result = await tool.execute(toolCall.arguments);

    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text: result.content ?? "",
      isError: false,
    };
  } catch (error) {
    return {
      role: "toolResult",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      text:
        error instanceof Error
          ? error.message
          : String(error),
      isError: true,
    };
  }
}
```

При успехе:

```text
toolResult
├── text: "42"
└── isError: false
```

При ошибке:

```text
toolResult
├── text: "connection timeout"
└── isError: true
```

Оба варианта попадают в history.

Tool по-прежнему может сообщать об ошибке выполнения через исключение; Loop лишь отвечает за то, чтобы оформить эту ошибку в сообщение, которое модель сможет прочитать на следующей итерации.

Тогда модель может поправить аргументы, взять другой Tool или прямо сказать пользователю, что операция не удалась.

Подготовку аргументов, проверку по Schema и проверку прав сюда пока не добавляем. Когда у самого `executeToolCall()` появится больше обязанностей, займёмся Tool Runtime отдельно.

## Главный цикл в Pi

Главный цикл Pi движется по той же цепочке обратной связи.

Сначала модель выдаёт assistant message, в которой может быть Tool Call:

```text
assistant message
      ↓
tool calls
      ↓
execute
```

После выполнения инструментов результаты дописываются в текущую историю сообщений:

```ts
currentContext.messages.push(...toolResults);
newMessages.push(...toolResults);
```

Следующий вызов LLM естественным образом увидит эти результаты.

Для этой главы важна только такая часть:

```text
LLM
 ↓
tool call
 ↓
tool
 ↓
tool result
 ↓
LLM
```

Позже Pi добавит вокруг Tool execution подготовку аргументов, валидацию, события жизненного цикла и прочую обработку.

Но всё это не меняет этот базовый путь обратной связи.

Запуск:

```bash
npm run demo
```

Простейший вывод выглядит примерно так:

```text
[user]
Сколько будет 12 + 30?

[assistant]
calculator({"a":12,"b":30})

[toolResult]
42

[assistant]
12 + 30 = 42
```

Теперь модель уже может продолжать работу, опираясь на Tool Result.

Однако `agentLoop()` по-прежнему остаётся одним цельным асинхронным вызовом.

Пока он не вернул управление, снаружи не видно, когда модель начала отвечать, когда выполняется Tool, и непонятно, до какой итерации мы уже дошли.

С этого вопроса и начинается Глава 02.
