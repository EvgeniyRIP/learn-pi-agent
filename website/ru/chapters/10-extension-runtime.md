---
title: "Глава 10: Extension Runtime"
description: "Расширения в Главе 09 по сути всё ещё были данными."
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/10-extension-runtime"}]]
---
# Глава 10: Extension Runtime

Расширения в Главе 09 по сути всё ещё были данными.

Skill — это файл.

Custom Message — это сообщение.

`addedToolNames` — тоже просто набор имён.

Теперь возьмём другую задачу.

Мы хотим загрузить настоящий код:

```text
перед выполнением delete_file проверять права

на message_end записывать состояние

зарегистрировать новый Tool hello

добавить команду /todos
```

Самый прямолинейный вариант может выглядеть так:

```ts
import extension from "./my-extension";

extension({
  agent,
  session,
  tools,
  config,
  eventBus,
});
```

Функциональность подключается очень быстро.

Но с этого момента Extension (расширение) начинает знать внутреннее устройство Harness.

Оно может напрямую менять `agent.state`, напрямую работать с Session, а может и завязаться на конкретную структуру данных, которую сейчас использует Tool Registry.

Стоит слегка отрефакторить внутренности Harness — и все такие Extension могут разом сломаться.

Поэтому решать на самом деле нужно не вопрос «как динамически сделать import модуля».

А вот какие:

```text
Какими возможностями Harness может пользоваться внешний код?
Как эти возможности продолжают существовать после загрузки?
Как во время выполнения они встраиваются в исходный путь Agent?
```

## Extension получает только набор возможностей для регистрации

Самая базовая форма Pi Extension — это module factory (фабрика модуля):

```ts
export default function (pi: ExtensionAPI) {
  // ...
}
```

factory может быть и async.

Extension не получает напрямую ни полный `AgentSession`, ни внутренний Registry.

Оно получает `ExtensionAPI`:

```ts
export default function (pi: ExtensionAPI) {
  pi.registerTool(helloTool);

  pi.registerCommand("todos", ...);

  pi.on("tool_call", async (event, ctx) => {
    // ...
  });
}
```

Единственная обязанность этой factory — регистрация.

Например:

```ts
export default function (pi: ExtensionAPI) {
  pi.registerTool(helloTool);
}
```

При загрузке module factory выполняется один раз.

После её выполнения остаётся не сама функция, а:

```text
helloTool registration
```

Когда потом модель вызывает:

```text
hello(...)
```

Extension factory заново не выполняется.

Runtime сразу находит уже зарегистрированный Tool.

С Handler и Command — то же самое.

Этап загрузки:

```text
extension module
      ↓
factory(api)
      ↓
register tool
register handler
register command
```

Этап выполнения:

```text
Tool Call
→ registered tool

Agent Event
→ registered handler

/todos
→ registered command
```

Extension module объявляет, что именно он хочет добавить.

Extension Runtime хранит эти registration и использует их в дальнейшем ходе выполнения.

Это разделение очень важно.

Если смешать «загрузку Extension» и «выполнение поведения Extension», Runtime очень быстро начнёт заново интерпретировать весь module при каждом срабатывании какой-нибудь возможности.

Pi же оставляет после себя набор уже зарегистрированных возможностей.

## Extension либо загружается целиком, либо не оставляет ничего

factory сама по себе — тоже внешний код.

Например:

```ts
export default function (pi: ExtensionAPI) {
  pi.registerTool(toolA);

  throw new Error("boom");
}
```

Если `registerTool()` сразу при вызове меняет глобальный Runtime, то, дойдя до этого места, мы получим очень неловкое состояние:

```text
toolA уже зарегистрирован

загрузка Extension провалилась
```

В системе остаётся половина Extension.

Поэтому загрузка не может фиксировать итоговые registration прямо по ходу выполнения factory.

Надёжнее такой порядок:

```text
create temporary registrations
        ↓
run factory
        ↓
success?
```

Успех:

```text
commit registrations
```

Неудача:

```text
discard registrations
```

Так неудачная загрузка одного Extension не оставит после себя половину набора Tool, Handler или Command.

А остальные Extension смогут спокойно загружаться дальше.

Полноценный loader в Pi должен ещё решать вопросы module loading, package, cache, reload и т. п.

Всё это относится к более внешнему слою загрузки ресурсов.

В этой главе остаётся только одно ограничение времени выполнения:

```text
набор registration, порождённый одним выполнением factory,
либо целиком попадает в Runtime,
либо целиком не попадает
```

## Extension Tool в итоге — обычный Tool

`registerTool()` вовсе не добавляет в Agent Loop:

```text
executeExtensionTool()
```

После регистрации Extension Tool попадает в тот набор Tool, которым Agent уже пользуется.

Loop по-прежнему видит:

```text
context.tools
```

Модель выдаёт:

```text
assistant
└── toolCall: hello(...)
```

Дальше всё идёт по пути, построенному ещё в Главе 03:

```text
lookup
prepare
validate
beforeToolCall
execute
afterToolCall
normalize
```

Семантика parallel / sequential batch из Главы 04 тоже продолжает действовать.

С точки зрения Agent Loop у встроенных Tool и Extension Tool нет двух разных моделей выполнения.

Иногда Extension Tool во время работы нужен кое-какой контекст от Harness, например:

```text
текущая рабочая директория
текущая Session
текущие active tools
```

Эти сведения Runtime может собрать в `ExtensionContext` в момент реального выполнения Tool и передать внутрь.

Extension не нужно искать текущую Session через глобальные переменные и не нужно знать, как Harness внутри хранит это состояние.

Новая возможность вошла в систему.

И при этом исходный Tool Runtime никто не обошёл стороной.

## Порядок регистрации Handler и есть порядок выполнения

Если у Extension всего один handler, достаточно просто его вызвать.

Когда Extension одновременно несколько, сначала нужно определиться с правилами их комбинирования.

Допустим, порядок загрузки такой:

```text
Extension A
  handler 1
  handler 2

Extension B
  handler 1
```

Runtime делает dispatch по одному, в порядке регистрации:

```text
A.handler1
A.handler2
B.handler1
```

Каждый handler дожидается через `await`.

Здесь нет прямого `Promise.all()`, как в Parallel Tool Execution.

Почему — видно на примере handler для `context`.

Допустим, исходные сообщения:

```text
messages0
```

Сначала A выполняет преобразование:

```text
messages0
    ↓ A
messages1
```

Затем B должен продолжить обработку:

```text
messages1
    ↓ B
messages2
```

а не так, чтобы A и B одновременно получили `messages0`, а потом решать, чей результат оставить.

Поэтому Context interception (перехват Context) — это цепочка.

В Главе 06 уже есть:

```text
transformContext()
```

Extension Runtime остаётся лишь подключить зарегистрированные context handler в эту точку:

```text
messages
   ↓
handler A
   ↓
handler B
   ↓
messages после transform
   ↓
LLM
```

В Core уже есть Context seam («шов» — точка, где система допускает подключение).

Extension просто регистрирует в этой точке дополнительное поведение.

## У разных Handler разные способы объединения результатов

Некоторые Handler только наблюдают за событиями.

Например:

```text
message_end
turn_end
agent_end
```

Получив событие, им достаточно записать лог или состояние.

С `tool_call` всё иначе.

Допустим, Permission Guard получает:

```text
delete_file(...)
```

и возвращает:

```ts
{
  block: true,
  reason: "Удаление файлов запрещено",
}
```

В этот момент следующие handler для `tool_call` выполняться уже не должны.

Runtime может сразу сделать short-circuit:

```ts
for (const handler of handlers) {
  const result = await handler(event, ctx);

  if (result?.block) {
    return result;
  }
}
```

Поэтому Extension Runtime — это не EventEmitter, который отвечает только за:

```text
emit(event)
```

У каждого seam своя семантика комбинирования:

```text
context
→ выход предыдущего передаётся следующему

tool_call
→ после block — немедленная остановка

message_end
→ уведомление по порядку
```

Только когда эти правила зафиксированы, Extension могут надёжно сочетаться внутри одного Runtime.

## Ошибка в Extension не должна валить остальные Extension

Extension — это внешний код.

Рано или поздно какой-нибудь Handler выбросит исключение.

Допустим:

```text
Extension A handler
→ throw
```

Если вслед за этим падает весь dispatch:

```text
A throws
↓
B не выполняется
C не выполняется
Agent run тоже прерывается
```

то ошибка одного Extension разрастается до ошибки всего Harness.

Pi изолирует исключения вокруг каждого отдельного handler.

Поэтому выполнение может продолжаться:

```text
A throws
   ↓
report error
   ↓
B still runs
```

Это проблема другого уровня, чем Tool error.

Если Tool, зарегистрированный Extension, выбрасывает ошибку в `execute()`, она по-прежнему идёт путём из Главы 03:

```text
Tool throws
    ↓
ToolResult(isError = true)
    ↓
модель видит неудачу
```

А вот если ошибку выбрасывает сам Handler вроде `message_end` или `tool_call`, — это сбой кода расширения внутри Extension Runtime.

Runner записывает ошибку и продолжает выполнять остальные handler.

## Extension в итоге снова подключается к исходному Harness

Если вернуть описанные выше регистрации на уже существующие механизмы, видно несколько путей.

Регистрация Tool:

```text
registerTool
    ↓
active tools
    ↓
Tool Runtime
```

Обработка Context:

```text
on("context")
    ↓
transformContext
    ↓
LLM call
```

Перехват Tool Call:

```text
on("tool_call")
    ↓
beforeToolCall
    ↓
Tool Runtime
```

Наблюдение за работой Agent:

```text
on("message_end")
    ↓
Agent Event
```

Сохранение состояния расширения:

```text
appendEntry
    ↓
Session
```

Сам Extension Runtime не стал заново изобретать:

```text
Extension Agent Loop
Extension Tool Loop
Extension Session
Extension Context
```

В основном он хранит две вещи:

```text
что внешний module может зарегистрировать
```

и:

```text
как эти registration выполняются на существующих seam
```

Agent Loop по-прежнему ничего не знает о существовании Extension module.

К этому моменту граница Core в Pi уже довольно отчётливо видна.

Такие возможности, как Permission, Plan Mode и Sub-agent, конечно, можно было бы вписать прямо в Agent Runtime.

Но теперь у нас уже есть:

```text
Tool registration
Tool interception
Context interception
Event handlers
Commands
Session entries
```

Куда интереснее вопрос: насколько далеко можно зайти, комбинируя эти готовые primitive.

Глава 11 продолжает отсюда.
