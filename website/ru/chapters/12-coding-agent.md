---
title: "Глава 12: Coding Agent"
description: "Теперь дадим Agent конкретную задачу:"
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/12-coding-agent"}]]
---
# Глава 12: Coding Agent

Теперь дадим Agent конкретную задачу:

```text
Исправь баг в calculator.ts и запусти тесты, чтобы подтвердить исправление.
```

Из предыдущих глав у нас уже есть:

```text
LLM Call
Tool Runtime
Parallel Tool Execution
Session
Context
Compaction
Skills
Extensions
```

В этой главе всё это помещается в настоящую задачу по изменению кода.

Инструменты, которые нужны Coding Agent, тоже вполне конкретны:

```text
read_file
write_file
edit
grep
bash
```

А к ним ещё:

```text
coding prompt
skills
extensions
workspace
```

Нового Agent Loop нет.

Эти возможности по-прежнему встраиваются в Runtime, построенный раньше.

## Сборка Coding Agent

Точку входа можно собрать в одной функции `createCodingAgent()`:

```ts
const tools = [
  ...createProductTools(cwd),
  ...extraTools,
];

const systemPrompt = buildProductPrompt(
  prefix,
  skills,
  tools,
);

const session = new TreeSession();

const runner = new ExtensionRunner({
  cwd,
  config,
  session,
});

await runner.load(extensions);

const hooks =
  createExtensionAwareConfig(runner);

const agent = new Agent({
  systemPrompt,
  tools,
  llm,
  config: {
    model,
    beforeToolCall:
      hooks.beforeToolCall,
    transformContext:
      hooks.transformContext,
    loadTools:
      hooks.loadTools,
  },
  initialMessages,
});
```

Здесь всё те же объекты из предыдущих глав:

```text
Agent
TreeSession
ExtensionRunner
Tool[]
```

Coding Tool кладутся в `tools`.

Skill участвует в system prompt.

Extension подключается к уже существующим Hook среды выполнения.

Существующую Session можно сначала восстановить в `initialMessages`, а уже потом создать Agent.

Работа продуктового уровня в основном сводится к тому, чтобы соединить эти части.

Несколько файловых Tool используют один и тот же `cwd`.

Все пути проходят через:

```ts
resolveToolPath(cwd, path)
```

Например,

```text
src/calculator.ts
```

разрешается относительно текущего workspace.

Но `cwd` — это не sandbox.

Путь вроде

```text
../outside.txt
```

по-прежнему может указать за пределы workspace.

Абсолютные пути тоже не становятся ограниченными автоматически только потому, что прошли через этот resolver.

Поэтому

```text
path resolution
```

отвечает лишь за то, чтобы определить, где находится файл.

Trust проекта, политики доступа к файлам и изоляция процессов — это отдельные границы.

## Coding Tool по-прежнему идут через прежний Tool Runtime

В этой главе добавляются:

```text
read_file
write_file
edit
grep
bash
```

Когда модель их вызывает, путь выполнения не меняется:

```text
Tool Call
    ↓
prepare / validate
    ↓
beforeToolCall
    ↓
execute
    ↓
ToolResult
```

Отсутствующий файл, неверные аргументы, упавшая команда — всё это в итоге превращается в Tool Result, который видит модель.

Agent Loop не нужно знать, что

```text
read_file — файловый инструмент

bash запускает shell

edit изменяет исходный код
```

Он обрабатывает только Tool Call и Tool Result.

### `edit` отвечает за то, чтобы изменение попало в точно определённое место

Модель хорошо справляется с тем, чтобы решить:

```text
в каком фрагменте кода проблема
на что его нужно заменить
```

Но при реальном изменении файла лучше не заставлять модель самой вычислять символьные offset.

`edit` в этой главе принимает:

```text
path
oldText
newText
```

Например, текущий код:

```ts
export function add(
  a: number,
  b: number,
) {
  return a - b;
}
```

Модель передаёт:

```text
oldText = "return a - b;"
newText = "return a + b;"
```

Затем программа проверяет, можно ли однозначно найти этот фрагмент текста:

```text
oldText не найден
→ fail

oldText встречается один раз
→ replace

oldText встречается несколько раз
→ fail
```

Если один вызов содержит несколько правок, все совпадения ищутся по содержимому файла до изменений, а заменяемые диапазоны проверяются на пересечение.

Модель отвечает за смысловые решения.

Программа отвечает за детерминированное размещение изменения.

Это та же граница, которую мы сохраняли с самого начала: работу, которую программа может выполнить однозначно, не нужно снова отдавать модели на угадывание.

### `bash` только выполняет команды

Tool `bash` отвечает за:

```text
cwd
timeout
AbortSignal
stdout
stderr
exit code
```

А вопрос

```text
можно ли вообще выполнять эту команду
```

в `bash.execute()` не помещается.

Permission Extension из Главы 11 может перехватить вызов до того, как Tool действительно доберётся до shell:

```text
bash("rm -rf keep/")
    ↓
tool_call
    ↓
permission extension
    ↓
block
```

После block Runtime всё так же возвращает Tool Result с ошибкой.

А

```text
bash("npm test")
```

может выполняться дальше как обычный Tool execution.

Так один и тот же Tool `bash` может работать под разными политиками.

Продуктовый уровень решает, какие Extension загружать.

Сам Tool сохраняет одни и те же обязанности по выполнению.

## Skill попадает в Context, когда он нужен задаче

При запуске Coding Agent каталог Skill (Skill catalog) попадает в system prompt.

Например:

```text
name: verify
description: после изменения кода запусти тесты, чтобы подтвердить результат
location: skills/verify.md
```

Сам текст Skill по-прежнему лежит в файле.

Модель видит текущую задачу:

```text
Исправь баг в calculator.ts
и запусти тесты, чтобы подтвердить исправление.
```

Решив, что `verify` здесь уместен, она может вызвать:

```text
read_file("skills/verify.md")
```

После этого текст Skill попадает в текущий run как обычный Tool Result.

Дальнейший процесс не содержит отдельной ветки для Skill:

```text
read Skill
    ↓
ToolResult
    ↓
model continues
    ↓
grep / read / edit / bash
```

Skill сообщает, как следует выполнять задачи такого типа.

Само выполнение по-прежнему ложится на уже существующие Tool.

В этой главе достаточно загрузить только Permission Gate.

Глава 11 уже показала, что Plan Mode и Subagent можно собрать средствами Extension Runtime, так что включать здесь все Extension ради «полноты» нет никакой необходимости.

Продуктовая точка входа выбирает только те возможности, которые нужны сейчас.

## Session и Compaction идут прежним путём

Задача по изменению кода тоже порождает обычную историю выполнения:

```text
user
assistant
toolResult
assistant
toolResult
...
```

Session не нужно дополнительно хранить что-то вроде:

```text
code-edit entry
grep entry
test entry
```

`grep` — это Tool Call.

`edit` — это Tool Call.

`npm test` — тоже Tool Call.

Когда run завершается, все они уже сохранены в Session в виде Message / Tool Result.

Если Session становится очень длинной, Compaction по-прежнему идёт путём из Главы 08:

```text
Session Tree
    ↓
CompactionEntry
    ↓
buildSessionContext()
    ↓
Agent messages
    ↓
transformContext()
    ↓
LLM
```

Compaction сначала определяет, какие canonical messages будут восстановлены из сохранённой Session.

Context handler у Extension по-прежнему срабатывает непосредственно перед вызовом модели.

Эти два слоя не слились только оттого, что мы перешли к Coding Agent.

## Полный прогон Bug Fix

Тест в fixture требует:

```text
add(2, 3) = 5
```

А в исходном коде сейчас:

```ts
return a - b;
```

Пользователь вводит:

```text
Исправь баг в calculator.ts
и запусти тесты, чтобы подтвердить исправление.
```

Один прогон может развернуться так.

Сначала появляется опасная команда:

```text
bash("rm -rf keep/")
```

Permission Extension блокирует её на этапе `tool_call`:

```text
bash
 ↓
permission extension
 ↓
block
 ↓
error ToolResult
```

Увидев причину отказа, модель продолжает работу.

Затем читает Skill для проверки:

```text
read_file("skills/verify.md")
```

Потом ищет нужный код:

```text
grep("function add", "src")
```

Читает файл:

```text
read_file("src/calculator.ts")
```

Сначала запускает тесты:

```text
bash("npm test")
```

Тесты падают.

Bash Tool выбрасывает ненулевой код выхода как ошибку выполнения, а Tool Runtime превращает её в:

```text
ToolResult(isError = true)
```

Получив реальный вывод тестов, модель переходит к изменению кода:

```text
edit(
  oldText = "return a - b;",
  newText = "return a + b;"
)
```

И снова выполняет:

```text
bash("npm test")
```

На этот раз тесты проходят.

Весь процесс можно записать так:

```text
user
│
│  исправь calculator.ts и запусти тесты
│
├─ bash("rm -rf keep/")
│    ↓
│  permission extension blocks
│    ↓
│  error ToolResult
│
├─ read_file("skills/verify.md")
│
├─ grep("function add", "src")
│
├─ read_file("src/calculator.ts")
│
├─ bash("npm test")
│    ↓
│  test fails
│    ↓
│  error ToolResult
│
├─ edit(
│    oldText = "return a - b;",
│    newText = "return a + b;"
│  )
│
├─ bash("npm test")
│    ↓
│  test passes
│
└─ final answer
```

Чтение файлов, изменение исходного кода и тесты здесь выполняются по-настоящему.

Модели не нужно заранее знать, сколько шагов займёт весь процесс.

В каждом turn она решает, что делать дальше, только на основе текущей history и последнего Tool Result.

Когда run завершается, новые сообщения дописываются в Session.

При повторном запуске:

```text
load TreeSession
    ↓
buildSessionContext()
    ↓
restore messages
    ↓
create Agent
    ↓
continue
```

Восстановленный Coding Agent использует всё тот же набор:

```text
Agent Loop
Tool Runtime
Context
Extension
```

Никакой отдельной «Coding Session» или «Coding Loop» нет.

У полноценного Coding Agent в Pi, конечно, гораздо больше всего:

```text
больше файловых инструментов
более полный edit
загрузка ресурсов
управление процессами
Trust
CLI / TUI
```

В эту главу мы не стали переносить всё это целиком.

Мы взяли только одну задачу, которую можно пройти от начала до конца:

```text
пользователь просит изменение
    ↓
Skill даёт инструкцию к задаче
    ↓
Tool исследуют и изменяют код
    ↓
Extension управляет политикой выполнения
    ↓
реальные тесты проверяют результат
    ↓
Session сохраняет историю выполнения
```

Механизмы, которые мы раньше разбирали по отдельности, здесь впервые работают одновременно — как единый Coding Agent.

И главное, что стоит из этого вынести, — именно это:

конкретный продукт может сколько угодно наращивать возможности, но Agent Loop, построенный в начале, ради этого переписывать заново не пришлось.
