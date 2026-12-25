---
title: "Глава 05: Steering & Follow-up"
description: "Сначала пользователь пишет:"
head: [["link",{"rel":"canonical","href":"https://yiz-hhh.github.io/learn-pi-agent/ru/chapters/05-steering-followup"}]]
---
# Глава 05: Steering & Follow-up

Сначала пользователь пишет:

```text
Проверь A, B и C
```

Модель уже вернула три Tool Call, и текущий batch выполняется.

И тут пользователь добавляет:

```text
B можно не проверять, проверь вместо него D
```

Когда передать это сообщение модели?

Если вставить его прямо в текущий turn, вопросов сразу станет больше:

```text
Отменять ли Tool, которые уже начали выполняться?

Что делать с Assistant Message, которое сейчас генерируется?

С какого места должна измениться текущая history?
```

Pi не позволяет новому сообщению вытеснять текущий turn.

Уже начатые Tool Call продолжают выполняться, их результаты, как обычно, записываются в history.

А когда этот turn завершится, новое сообщение войдёт в следующий вызов LLM.

## Steering меняет только следующий turn

Допустим, текущее Assistant Message уже запросило:

```text
toolCall A
toolCall B
toolCall C
```

Steering (сообщение, которое корректирует курс агента прямо во время работы) приходит, пока эти три Tool выполняются.

Текущий turn всё равно проходит до конца:

```text
assistant
    ↓
tool batch
    ↓
tool results
    ↓
turn_end
    ↓
check steering
    ↓
next turn
```

Поэтому сначала history приходит к такому виду:

```text
user:
Проверь A, B и C

assistant:
  toolCall A
  toolCall B
  toolCall C

toolResult A
toolResult B
toolResult C
```

И только потом добавляется новое user message:

```text
user:
B можно не проверять, проверь вместо него D
```

Следующий вызов модели увидит одновременно:

```text
результаты, уже полученные в прошлом turn
+
новое требование, которое пользователь только что добавил
```

Steering меняет входные данные следующего вызова LLM.

Он не отзывает уже сгенерированное Assistant Message и не отменяет уже начатое Tool execution.

У исходного Loop была только одна причина продолжать работу:

```ts
while (hasMoreToolCalls) {
  ...
}
```

С появлением Steering добавляется вторая:

```ts
while (
  hasMoreToolCalls ||
  pendingMessages.length > 0
) {
  ...
}
```

После полного завершения каждого turn Steering считывается заново:

```ts
pendingMessages =
  (await config.getSteeringMessages?.()) ?? [];
```

Если новых сообщений нет, Loop выходит по прежнему условию.

Если есть — в начале следующего turn они записываются в history:

```ts
for (const message of pendingMessages) {
  await emit({
    type: "message_start",
    message: { ...message },
  });

  await emit({
    type: "message_end",
    message: { ...message },
  });

  context.messages.push(message);
  newMessages.push(message);
}

pendingMessages = [];
```

Никакой отдельной:

```text
role: steering
```

здесь нет.

В итоге модель видит самое обычное user message.

Слово Steering описывает лишь то, в какой момент run это сообщение попадает в Loop.

## Follow-up появляется ещё позже

Есть и другой случай.

Модель уже закончила ответ:

```text
assistant:
Задача выполнена.
```

Tool Call нет, необработанного Steering тоже нет.

По условию внутреннего Loop этот run уже можно завершать.

И как раз в этот момент пользователь присылает:

```text
А теперь сведи это в три пункта
```

Это сообщение приходит позже, чем Steering.

Если проверять сообщения только после завершения каждого turn, к этому моменту контрольная точка уже пройдена.

Поэтому перед обычным завершением нужно посмотреть ещё раз:

```ts
const followUpMessages =
  (await config.getFollowUpMessages?.()) ?? [];

if (followUpMessages.length > 0) {
  pendingMessages = followUpMessages;
  continue;
}

break;
```

Без Follow-up:

```text
current task finished
        ↓
follow-up = []
        ↓
agent_end
```

С Follow-up:

```text
current task finished
        ↓
follow-up exists
        ↓
pendingMessages = follow-up
        ↓
next turn
```

В history Follow-up попадает точно так же, как Steering.

В итоге это всё равно:

```text
user message
```

Разница только в месте проверки.

Steering:

```text
turn_end
    ↓
check steering
    ↓
continue current run
```

Follow-up:

```text
inner loop would stop
    ↓
check follow-up
    ↓
continue instead of agent_end
```

Если насильно слить эти два входа в один `getPendingMessages()`, который читается когда угодно, порядок событий во времени размоется.

Если читать его в каждом turn, Follow-up, которому положено дождаться самого конца run, попадёт внутрь раньше времени.

Если читать только в конце, Steering не успеет вовремя повлиять на следующий вызов LLM.

На самом деле здесь нужно сохранить две разные контрольные точки (checkpoint).

## Двойной цикл в Pi

С этими двумя контрольными точками у Loop естественным образом появляется ещё один уровень:

```ts
pendingMessages =
  await getSteeringMessages();

while (true) {

  while (
    hasMoreToolCalls ||
    pendingMessages.length > 0
  ) {

    // inject pending messages
    // call LLM
    // execute tools
    // turn_end

    pendingMessages =
      await getSteeringMessages();
  }

  const followUpMessages =
    await getFollowUpMessages();

  if (followUpMessages.length > 0) {
    pendingMessages = followUpMessages;
    continue;
  }

  break;
}

agent_end
```

Внутренний цикл ведёт задачу, которая выполняется прямо сейчас.

После завершения каждого turn Steering может продлить работу на следующий turn.

Когда во внутреннем цикле уже нет ни Tool Call, ни необработанного Steering, внешний цикл проверяет Follow-up.

И только если новых сообщений нет и здесь, действительно отправляется `agent_end`.

Одна граница при этом не изменилась.

Если Assistant Message завершается с:

```text
error
aborted
```

текущий run сразу прекращается.

В этом случае ни Steering, ни Follow-up уже не запрашиваются.

Follow-up может подхватить run, который штатно собирается завершиться, но не перезапустит run, который уже был прерван (abort).

Запуск:

```bash
npm run demo
```

Первое сообщение может войти после завершения полного turn:

```text
turn 1
  user: Посчитай 12 + 30
  calculator → 42
turn_end

steering:
  Заодно верни мне эхом hello

turn 2
  user: Заодно верни мне эхом hello
  echo → hello
```

Второе приходит, когда run уже собирался завершиться:

```text
assistant final response
    ↓
no tool call
no steering
    ↓
follow-up:
  Посчитай ещё 100 - 40
    ↓
new turn
```

В итоге оба сообщения — просто обычные user message.

Их влияние на Loop определяется моментом, когда они поступили.

Теперь входные данные одного run определяются уже не только той пачкой messages, с которой он стартовал.

Что ещё Runtime может сделать с накопленным Context перед следующим вызовом модели?

С этого вопроса начинается Глава 06.
