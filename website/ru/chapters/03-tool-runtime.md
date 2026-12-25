---
title: "Глава 03: Tool Runtime"
description: "После Главы 02 Agent Loop уже умеет показывать наружу, как он работает."
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/03-tool-runtime"}]]
---
# Глава 03: Tool Runtime

После Главы 02 Agent Loop уже умеет показывать наружу, как он работает.

А вот выполнение инструментов пока совсем простое:

```ts
const tool = context.tools?.find(
  (t) => t.name === toolCall.name,
);

try {
  const result = await tool.execute(
    toolCall.arguments,
  );

  return createToolResult(result);
} catch (error) {
  return createErrorResult(error);
}
```

Для такого вызова:

```text
calculator({ a: 12, b: 30 })
```

этого вполне достаточно.

Но модель может сгенерировать и такое:

```text
calculator({
  a: "twelve",
  b: 30
})
```

Хотя `calculator` явно требует, чтобы `a` было number.

Если Runtime по-прежнему будет напрямую вызывать `execute()`, проверку аргументов придётся снова размазать по всем Tool.

Бывают и вызовы, у которых с аргументами всё в порядке, но перед выполнением нужна дополнительная проверка:

```text
write_file(...)
    ↓
permission check
    ↓
execute
```

А после выполнения инструмента может понадобиться дописать metadata, поправить результат или сообщить Loop, что текущая задача уже выполнена.

Вокруг `tool.execute(args)` скапливается всё больше забот.

И сваливать их дальше в Agent Loop незачем.

## Через что проходит Tool Call перед выполнением

Сначала разложим по порядку шаги, которые предшествуют реальному выполнению Tool:

```text
tool call
   ↓
lookup
   ↓
prepare
   ↓
validate
   ↓
beforeToolCall
   ↓
execute
```

Первый шаг — lookup (поиск).

Модель сообщает только имя Tool:

```text
calculator
```

Runtime должен найти его реализацию среди доступных сейчас инструментов.

Если найти не удалось:

```text
toolCall("weather")
      ↓
lookup
      ↓
not found
      ↓
error ToolResult
```

На этом вызов заканчивается — до Tool дело не доходит.

Когда Tool найден, аргументы от модели можно сначала пропустить через `prepare`.

```text
model arguments
      ↓
prepare
      ↓
tool arguments
```

На этом шаге можно преобразовать аргументы в том виде, в каком их выдала модель, во входные данные, которые реально ожидает Tool.

Затем выполняется schema validation (проверка по схеме).

Допустим, Tool объявляет:

```text
a: number
b: number
```

А модель возвращает:

```text
a: "twelve"
b: 30
```

Такой вызов сразу завершится ошибкой внутри Runtime — `calculator.execute()` вообще не будет вызван.

Когда аргументы признаны корректными, остаётся ещё одна точка перехвата перед выполнением:

```text
validated arguments
        ↓
beforeToolCall
        ↓
   allow / block
```

Сюда можно подвесить политики вроде прав доступа или ограничений на число вызовов.

Если вызов заблокирован (block), Runtime всё равно формирует неуспешный Tool Result, чтобы в следующем turn модель увидела причину.

К моменту, когда Tool действительно запускается, вызов уже прошёл через:

```text
lookup
  ↓
prepare
  ↓
validate
  ↓
beforeToolCall
  ↓
execute
```

Agent Loop не обязан знать, почему именно и на каком из этих этапов произошёл сбой.

В итоге он получает только один Tool Result.

## Tool Execution тоже нужны события

Глава 02 уже вывела наружу:

```text
agent
turn
message
```

Но и сам Tool может выполняться долго.

Поэтому Runtime добавляет ещё:

```text
tool_execution_start
tool_execution_update
tool_execution_end
```

У `tool_execution_start` важный момент срабатывания: оно происходит до lookup.

Например, модель запросила Tool, которого вообще не существует:

```text
tool_execution_start
        ↓
      lookup
        ↓
     not found
        ↓
tool_execution_end
```

Здесь `start` означает:

```text
Runtime начал обрабатывать этот Tool Call
```

а не:

```text
execute() у Tool уже начал выполняться
```

Поэтому неудачный lookup, некорректные аргументы, блокировка перед выполнением и исключение внутри самого Tool — всё это укладывается в один и тот же жизненный цикл Tool Call.

Долго работающий Tool может ещё и сам сообщать о ходе выполнения:

```ts
await tool.execute(
  args,
  (partialResult) => {
    emit({
      type: "tool_execution_update",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      args: toolCall.arguments,
      partialResult,
    });
  },
);
```

Например:

```text
tool_execution_start

tool_execution_update  10%
tool_execution_update  40%
tool_execution_update  80%

tool_execution_end
```

Эти update лишь описывают текущее состояние выполнения и в историю сообщений не попадают.

В history по-прежнему записывается только итоговый Tool Result.

## Возвращаемые значения Tool в итоге приводятся к Tool Result

Собственное возвращаемое значение Tool может быть богаче, чем Agent Message:

```ts
{
  content,
  details,
  usage,
  terminate,
  addedToolNames,
}
```

Agent Loop не должен разбираться в структуре результата каждого отдельного Tool.

Поэтому после выполнения Tool результат проходит ещё через:

```text
execute
   ↓
afterToolCall
   ↓
normalize
   ↓
ToolResult
```

`afterToolCall` даёт последний шанс обработать результат выполнения.

Затем `normalize` приводит результат к единому `ToolResultMessage`:

```text
ToolResultMessage
├── role
├── toolCallId
├── toolName
├── text
├── details
├── usage
├── terminate
└── isError
```

Так путь, который видит Loop, остаётся прежним:

```text
assistant(toolCall)
        ↓
    Tool Runtime
        ↓
    toolResult
```

Ошибки идут через тот же выход.

Tool не существует:

```text
lookup
  ↓
ToolResult(isError = true)
```

Ошибка в аргументах:

```text
validate
  ↓
ToolResult(isError = true)
```

Tool сам выбросил исключение:

```text
execute
  ↓
throw
  ↓
ToolResult(isError = true)
```

Tool может и дальше сообщать о неудаче через исключения.

А Runtime отвечает за то, чтобы сбои на разных этапах свести к единому результату, который модель увидит в следующем turn.

## Как Pi разбивает этот путь выполнения

Pi не запихивает всю эту логику в один разрастающийся `executeToolCall()`.

Основные этапы разнесены так:

```text
prepareToolCall

  lookup
  prepare
  validate
  beforeToolCall

        ↓

executePreparedToolCall

  execute
  onUpdate

        ↓

finalizeExecutedToolCall

  afterToolCall

        ↓

createToolResultMessage

  normalize
```

Глава 03 не копирует разбиение Pi на функции один в один, но сохраняет те же этапы выполнения.

Здесь видна граница, которая важнее любых имён функций.

Agent Loop решает только одно:

```text
сейчас есть пачка Tool Call
→ выполнить их
→ записать результаты в history
```

А Tool Runtime решает:

```text
существует ли такой вызов
корректны ли аргументы
можно ли продолжать перед выполнением
как запускается Tool
как в итоге выглядит результат
```

Сложность, связанная с Tool, растёт — но Loop больше не обязан расти вместе с ней.

На этом уровне есть ещё одно поле, которое влияет на Loop:

```ts
terminate: true
```

Оно означает, что какой-то Tool считает текущую задачу завершённой.

Но одно assistant message может запросить сразу несколько Tool:

```text
tool A
tool B
tool C
```

Поэтому `terminate: true` от одного Tool не может сразу оборвать весь batch.

Pi дожидается завершения всей пачки и только потом проверяет:

```ts
finalizedCalls.length > 0 &&
finalizedCalls.every(
  (call) => call.result.terminate === true,
)
```

Например:

```text
A  true
B  true
C  true

→ stop
```

А вот так:

```text
A  true
B  false
C  true

→ continue
```

Отдельный Tool описывает только собственный результат выполнения.

Останавливать ли дальнейший Loop, решают результаты всей пачки вместе.

Запуск:

```bash
npm run demo
```

Обычный Tool Call теперь проходит через:

```text
assistant(toolCall)
        ↓
tool_execution_start
        ↓
lookup
prepare
validate
beforeToolCall
        ↓
execute
        ↓
afterToolCall
normalize
        ↓
tool_execution_end
        ↓
toolResult
```

Agent Loop в итоге по-прежнему имеет дело только с Tool Call и Tool Result.

Но если в одном turn появляется несколько независимых друг от друга Tool Call, сейчас это всё ещё выглядит так:

```ts
for (const call of toolCalls) {
  outcomes.push(
    await executeToolCall(call),
  );
}
```

Время работы трёх Tool просто складывается.

С этой проблемы начинается Глава 04.
