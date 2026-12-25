---
title: "Глава 08: Context Compaction"
description: "В Главе 07 мы научились полностью сохранять Session."
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/08-context-compaction"}]]
---
# Глава 08: Context Compaction

В Главе 07 мы научились полностью сохранять Session.

Теперь предположим, что active branch становится всё длиннее:

```text
U1
A1
Tool1
U2
A2
Tool2
...
U80
A80
```

Session Tree может хранить эти Entry сколько угодно долго.

Проблема возникает при следующем запуске.

Когда ветка восстанавливается по active leaf, получаемый `messages` тоже становится всё длиннее. Session стремится сохранить полную историю, а модель не может вечно принимать всё содержимое целиком.

Самое прямолинейное решение:

```ts
messages = compact(messages);
```

Текущий Context действительно стал короче.

Но это сжатие существует только в памяти.

После перезапуска программы Session снова полностью восстановит старую branch, а при переключении на другую branch будет непонятно, какой из summary должен действовать.

Поэтому если сжатие длинной сессии должно по-настоящему стать частью Session, недостаточно просто изменить временный `Message[]`.

## Compaction тоже сохраняется как Entry

Закончив сжатие, Pi не удаляет старые Entry.

Вместо этого он добавляет в текущую branch новую `CompactionEntry`:

```ts
type CompactionEntry = {
  type: "compaction";

  id: string;
  parentId: string | null;
  timestamp: string;

  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
};
```

Допустим, текущая branch такая:

```text
U1 → A1 → T1 → U2 → A2 → U3 → A3
```

После одного Compaction все прежние Entry остаются на месте:

```text
U1 → A1 → T1 → U2 → A2 → U3 → A3 → C
```

`C` — это и есть `CompactionEntry` этого сжатия.

Как и у любой другой Entry, у неё есть:

```text
id
parentId
timestamp
```

И она тоже становится новым leaf.

Сама Session от этого не становится короче.

На самом деле добавляется лишь одна запись:

```text
при восстановлении Context отсюда и дальше
предшествующий участок истории можно заменить на summary.
```

Предположим, что:

```text
U1 → A1 → T1 → U2 → A2
```

сжато в summary, а:

```text
U3 → A3
```

сохраняется в исходном виде.

Тогда `CompactionEntry` сохранит:

```text
summary = "В предыдущей части сессии было сделано…"

firstKeptEntryId = U3.id
```

`firstKeptEntryId` указывает на:

```text
первую Entry, которая сохраняется в исходном виде
```

а не на последнюю Entry, покрытую summary.

Дальше история продолжает расти:

```text
U1 → A1 → T1 → U2 → A2 → U3 → A3 → C → U4 → A4
```

Из Session по-прежнему не удалено ни одной Entry.

Короткий Context появляется на следующем шаге.

## Compaction применяется только при восстановлении текущего Context

В Главе 07 мы сначала находили текущий path, двигаясь от active leaf.

Без Compaction Message Entry можно было напрямую спроецировать в `Message[]`.

Если же на active path уже есть `CompactionEntry`, reconstruction (восстановление) находит на текущем пути самый последний Compaction.

Допустим, полный путь такой:

```text
U1
A1
T1
U2
A2
U3
A3
C
U4
A4
```

Причём:

```text
C.summary = "В предыдущей части сессии было сделано…"
C.firstKeptEntryId = U3
```

После восстановления Agent получает уже не:

```text
U1
A1
T1
U2
A2
U3
A3
U4
A4
```

а:

```text
Compaction Summary
U3
A3
U4
A4
```

Сжатые `U1 ~ A2` по-прежнему существуют в файле Session.

Просто текущая Context reconstruction больше не проецирует эти Entry в Agent одну за другой.

Здесь нет второго файла:

```text
compacted-session.json
```

И исходная Session не переписывается в сжатую версию.

Session Tree продолжает хранить полную историю.

Короткий Context — это лишь рабочее представление, заново построенное из этого дерева.

Это важно, потому что branch, восстановление и сохранение могут и дальше опираться на структуру из Главы 07, и ради Compaction не нужно поддерживать параллельное состояние.

## retained tail не может начинаться с произвольного места

`firstKeptEntryId` тоже нельзя выбирать как попало, ориентируясь только на число токенов.

Например, в history есть:

```text
assistant(toolCall)
toolResult
user
assistant
```

Если cut point (точка отсечения) придётся на:

```text
toolResult
```

то retained tail (сохраняемый хвост) окажется таким:

```text
toolResult
user
assistant
```

Соответствующий Tool Call уже покрыт summary.

При следующей отправке в Provider этот Tool Result лишится предшествующего ему вызова.

В Главе 06 мы уже сталкивались с тем же ограничением:

```text
Context может становиться короче
```

но нельзя разрывать протокольную связь Tool Call / Tool Result.

Поэтому cut point должен не только укладываться в token budget, но и приходиться на безопасную границу.

Например, можно начинать с:

```text
user
```

Или сохранить целиком:

```text
assistant(toolCall)
toolResult
```

Но нельзя оставить из этой пары только `toolResult`.

И в Session в итоге записывается не:

```text
array index = 37
```

а стабильный:

```text
firstKeptEntryId
```

После перезапуска программы и повторной загрузки JSONL начало retained tail по-прежнему можно найти по id Entry.

## Compaction принадлежит только той branch, которая через него проходит

`CompactionEntry` сама по себе — узел Session Tree.

Поэтому она естественным образом влияет только на пути, проходящие через этот узел.

Допустим:

```text
A → B → C → D → E → C1 → F → G
```

`C1` — это Compaction.

Когда текущий leaf стоит на `G`, active path проходит через `C1`.

Поэтому reconstruction использует:

```text
C1 summary
+
retained tail
+
later messages
```

Но если позже от более раннего `C` ответвится новая branch:

```text
A → B → C → X → Y
```

этот путь вообще не проходит через `C1`.

И при восстановлении `Y` этот summary использоваться не будет.

Не нужно дополнительно поддерживать:

```text
session.compacted = true
```

потому что «был ли Compaction» — это не глобальное свойство Session.

Это просто одна Entry на конкретном пути истории.

В длинной сессии позже может случиться и второй Compaction:

```text
...
C1
...
C2
...
```

Старый `C1` остаётся в дереве.

Если текущий active path уже проходит через `C2`, reconstruction использует самый последний Compaction:

```text
C2 summary
retained tail after C2
later messages
```

Изменять или удалять `C1` не нужно.

Это прямое следствие того, что Compaction помещён в Session Tree:

branch-local semantics (семантику, локальную для ветки) не приходится проектировать отдельно.

Она опирается на отношения путей, которые уже выражены через `parentId`.

## Compaction и `transformContext()` работают на разных уровнях

После успешного Compaction не нужно ждать перезапуска программы, чтобы он вступил в силу.

Как только новая `CompactionEntry` записана в Session, текущий Context можно сразу перестроить:

```ts
const result = await compactSession(...);

if (result) {
  agent.replaceMessages(result.context);
}
```

Следующий `prompt()` продолжит уже с:

```text
summary
retained tail
```

Здесь хорошо видна и разница между Главой 06 и Главой 08.

`transformContext()` работает так:

```text
текущий Agent Context уже есть
        ↓
что на самом деле отправить в этом LLM call
```

А Compaction — так:

```text
полная branch из Session
        ↓
как восстановить из неё более короткие canonical messages
```

Поэтому порядок такой:

```text
Session Tree
    ↓
apply latest CompactionEntry
    ↓
canonical Agent messages
    ↓
transformContext()
    ↓
current LLM input
```

Compaction не заменяет `transformContext()`.

А `transformContext()` не отвечает за сохранение Compaction.

Pi и здесь не заставляет Agent Loop разбираться в:

```text
summary format
token threshold
retained tail policy
branch compaction state
```

В итоге Loop по-прежнему получает лишь новые `messages`.

Семантика истории длинной сессии остаётся на уровне Session.

Запуск:

```bash
npm run demo
```

До Compaction в Session может быть 7 Entry:

```text
U1
A1
T1
U2
A2
U3
A3
```

После выполнения их становится даже больше — 8, потому что добавилась лишь одна `CompactionEntry`.

Но восстановленный Context сокращается до:

```text
Compaction Summary
U3
A3
```

Когда диалог продолжается, новые сообщения строятся уже поверх этого canonical Context.

Исходная история по-прежнему полностью хранится в Session Tree.

Теперь Session может одновременно сохранять:

```text
полную историю
```

и:

```text
ограниченный рабочий Context
```

Дальше нас ждёт сложность другого рода.

У разных проектов есть собственные описания предметной области, рабочие процедуры и знания, которые можно подгружать по мере необходимости.

Если ради каждого нового вида знаний менять Harness, он и сам быстро начнёт разбухать.

Глава 09 продолжает именно с этого вопроса.
