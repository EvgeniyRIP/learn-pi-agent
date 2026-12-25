---
title: "Глава 00: Minimal LLM Call"
description: "Простейшей чат-программе достаточно хранить список сообщений и передавать его модели."
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/00-minimal-llm-call"}]]
---
# Глава 00: Minimal LLM Call

Простейшей чат-программе достаточно хранить список сообщений и передавать его модели.

```ts
const response = await anthropic.messages.create({
  model,
  system,
  messages,
});
```

Пока в диалоге есть только обычный текст от `user` и `assistant`, этого вполне хватает. Сообщения можно описывать прямо типами из Provider SDK (SDK конкретного поставщика модели), а полученный ответ — просто дописывать обратно в историю.

На этом этапе ещё не видно, зачем проектировать собственный Message.

Всё начинает меняться, когда появляется Tool Calling.

## Tool Calling пускает различия Provider в Runtime

Допустим, пользователь спрашивает:

```text
Какая сейчас погода в Сингапуре?
```

Модель решает вызвать:

```text
get_weather({ city: "Singapore" })
```

Anthropic помещает этот вызов в блок `tool_use` внутри assistant message:

```ts
{
  role: "assistant",
  content: [
    {
      type: "tool_use",
      id: "call_123",
      name: "get_weather",
      input: {
        city: "Singapore"
      }
    }
  ]
}
```

Программа выполняет инструмент и получает:

```text
31°C, cloudy
```

Чтобы вернуть результат в Anthropic, нужно собрать `user` message и положить в неё блок `tool_result`:

```ts
{
  role: "user",
  content: [
    {
      type: "tool_result",
      tool_use_id: "call_123",
      content: "31°C, cloudy"
    }
  ]
}
```

Здесь `role: "user"` — просто способ представления в протоколе Anthropic Messages API. На самом деле о том, что это результат инструмента, говорит вложенный `tool_result`.

В OpenAI Responses API тот же самый процесс выглядит иначе.

Запрашивая инструмент, модель возвращает:

```ts
{
  type: "function_call",
  call_id: "call_123",
  name: "get_weather",
  arguments: "{\"city\":\"Singapore\"}"
}
```

А после выполнения инструмента обратно передаётся:

```ts
{
  type: "function_call_output",
  call_id: "call_123",
  output: "31°C, cloudy"
}
```

По сути обе стороны описывают одно и то же:

```text
модель запрашивает get_weather
        ↓
программа выполняет инструмент
        ↓
возвращает "31°C, cloudy"
```

Но представление в API уже заметно различается:

| | Anthropic Messages | OpenAI Responses |
| --- | --- | --- |
| Tool Call | `tool_use` content block | `function_call` item |
| Аргументы вызова | `input` object | `arguments` JSON string |
| ID вызова | `id` | `call_id` |
| Tool Result | `tool_result` content block | `function_call_output` item |
| Связь с вызовом | `tool_use_id` | `call_id` |
| Где лежит результат | внутри message с `role: "user"` | отдельный input item |

Обычные текстовые сообщения ещё можно сопоставить почти напрямую. С Tool Calling разница уже не сводится к паре переименованных полей.

Если Runtime внутри хранит сообщения прямо в формате Anthropic, то после выполнения инструмента Tool Runtime тоже придётся знать про:

```text
role: user
content:
  type: tool_result
  tool_use_id: ...
```

А когда подключим OpenAI, этой же части придётся разбираться ещё и в:

```text
type: function_call_output
call_id
output
```

Так протокол Provider выходит за пределы того единственного места, где вызывается модель, и просачивается в Tool Runtime.

Дальше — больше: Session сохраняет Provider Message, обработка Context тоже работает с Provider Message. Различие, которое касалось только способа подключения модели, в итоге затрагивает всю цепочку выполнения.

Вот теперь действительно пора разделить эти две стороны.

## Собственные сообщения для Agent

С точки зрения Agent Runtime ему не нужно знать, почему Anthropic использует `tool_result`, и почему у OpenAI это называется `function_call_output`.

Какой инструмент запросила модель:

```ts
{
  role: "assistant",
  toolCalls: [
    {
      id: "call_123",
      name: "get_weather",
      arguments: {
        city: "Singapore"
      }
    }
  ]
}
```

Что произошло после выполнения инструмента:

```ts
{
  role: "toolResult",
  toolCallId: "call_123",
  toolName: "get_weather",
  text: "31°C, cloudy",
  isError: false
}
```

Этой информации уже достаточно для всего остального Runtime.

Поэтому в истории можно хранить собственный `Message` агента:

```text
Message
├── user
├── assistant
│   ├── text
│   └── toolCalls
└── toolResult
    ├── toolCallId
    ├── toolName
    ├── text
    └── isError
```

А в нужный протокол он преобразуется только тогда, когда мы действительно собираемся вызвать Provider.

На примере Anthropic adapter:

```text
Message[]
    ↓
convertToLlm()
    ↓
Anthropic Message[]
    ↓
LLM
```

`toolResult` в Runtime:

```text
toolResult
toolCallId = call_123
text = "31°C, cloudy"
```

только в adapter превращается в формат Anthropic:

```text
user
└── tool_result
    └── tool_use_id = call_123
```

Соответствующий код преобразования выглядит примерно так:

```ts
case "toolResult":
  pendingToolResults.push({
    type: "tool_result",
    tool_use_id: m.toolCallId ?? "",
    content: m.text ?? "",
    is_error: m.isError ?? false,
  });
  break;
```

Если позже появится OpenAI adapter, то тот же самый Runtime Message в другом adapter станет:

```text
function_call_output
└── call_id = call_123
```

Agent Loop при этом менять не нужно.

Различия между Provider заканчиваются на `convertToLlm()`.

Пока были только текстовые сообщения, мы не добавляли этот слой заранее «на случай, если когда-нибудь понадобится больше Provider». Собственный Message по-настоящему пригодился только тогда, когда Tool Calling начал протаскивать протокол в Runtime.

## Pi оставляет преобразование на LLM call boundary

Agent Loop в Pi тоже всё время работает со своим `AgentMessage`.

В `agent-loop.ts` есть очень прямолинейный комментарий:

> “Agent loop that works with AgentMessage throughout. Transforms to Message[] only at the LLM call boundary.”

Путь перед вызовом модели такой:

```text
AgentMessage[]
      ↓
transformContext()
      ↓
convertToLlm()
      ↓
Message[]
      ↓
LLM
```

Протокол конкретного Provider остаётся в реализациях дальше по цепочке. Agent Loop по-прежнему видит единые сообщения `user`, `assistant`, `toolResult` и т. д.

В Главе 00 оставлен лишь минимальный кусок этого пути:

```text
Agent Message
      ↓
Anthropic adapter
      ↓
Anthropic API
```

Сейчас есть только Anthropic adapter, но внутренний Message из-за этого не превратился в Anthropic Message.

В коде заодно оставлен потоковый (streaming) интерфейс:

```ts
interface LLMAdapter {
  complete(
    input: LLMRequest,
    signal?: AbortSignal,
  ): AsyncIterable<AssistantMessageEvent>;
}
```

Один потоковый вызов может последовательно выдавать:

```text
start
text_delta
text_delta
...
done
```

В этой главе нужен только итоговый `AssistantMessage`, поэтому пока обрабатываем только `done`. Инкрементальные события не нужно сейчас протаскивать дальше в Runtime — займёмся ими позже, когда действительно понадобится наблюдать за ходом выполнения Agent.

Запуск:

```bash
npm run demo
```

Пока вся цепочка вызова совсем короткая:

```text
Message[]
   ↓
convertToLlm()
   ↓
Provider
   ↓
AssistantMessage
```

Получили обычный текстовый ответ — и вызов закончен.

С Tool Call всё иначе.

```text
LLM
 ↓
tool call
 ↓
execute
 ↓
tool result
```

Программа уже знает, что вернул инструмент, а модель — ещё нет.

Этот Tool Result нужно передать в следующий вызов модели.

С этого вопроса и начинается Глава 01.
