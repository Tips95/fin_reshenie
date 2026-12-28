# Rassrochka SaaS

Монорепозиторий платформы учёта клиентов и рассрочки для юридических компаний.

## Структура

```
/backend   — FastAPI (Python), API и бизнес-логика
/frontend  — Next.js 14 (App Router), веб-интерфейс
```

## Локальный запуск (без Docker)

### Backend

```bash
cd backend
python -m venv .venv
.venv\Scripts\activate   # Windows
pip install -r requirements.txt

# Миграции (нужен запущенный PostgreSQL)
alembic upgrade head

uvicorn app.main:app --reload --port 8000
```

Проверка: http://localhost:8000/api/health

### Тестовый пользователь (после миграций)

```bash
python -m app.services.seed
# admin@reshenie.local / admin123
```

### Auth API

| Метод | Путь | Описание |
|-------|------|----------|
| POST | `/api/auth/login` | Логин (email или телефон + пароль) → access + refresh JWT |
| POST | `/api/auth/request-password-reset` | Запрос кода по логину менеджера |
| POST | `/api/auth/reset-password` | Смена пароля по одноразовому коду |
| POST | `/api/auth/refresh` | Обновление пары токенов по refresh JWT |
| GET | `/api/auth/me` | Текущий пользователь (Bearer access token) |

Проверка ролей в эндпоинтах — через dependency `require_roles(...)` (owner / manager / call_center).

### Самостоятельное восстановление пароля

Офисный, старший или удалённый менеджер нажимает «Забыли пароль?» и вводит логин.
При двух настроенных каналах ввод телефона выбирает WhatsApp, а ввод email — почту.
Если настроен один канал, можно использовать любой из своих логинов.
Код придёт только на соответствующий контакт из профиля. У каждого сотрудника должен быть свой действующий контакт.

- Для WhatsApp задайте на сервере `GREEN_API_URL`, `GREEN_API_ID_INSTANCE` и `GREEN_API_TOKEN_INSTANCE`. Доступ к исходящим сообщениям отправителя даёт доступ к кодам. Используйте закрытый аккаунт. Настройки рассылок из интерфейса организации для восстановления не используются.
- Для почты задайте `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` и `SMTP_PORT` (465 для TLS или 587 для STARTTLS). Если адрес отправителя отличается от логина, укажите `SMTP_FROM`.
- Для перехода из сообщения сразу к новому паролю укажите в `PASSWORD_RESET_PUBLIC_URL` адрес сайта с HTTPS без пути. Если адрес пуст, придёт только код.

Код действует 15 минут. На аккаунт разрешено до четырёх отправок за час с интервалом от минуты.
После смены пароля старые сеансы закрываются. Запасной вариант доступен руководителю в разделе «Команда».

### CRUD API (шаг 5)

| Ресурс | Путь | Права |
|--------|------|-------|
| Организация | `GET/PATCH /api/organizations/current` | все / owner |
| Пользователи | `GET/POST/PATCH/DELETE /api/users` | owner |
| Тарифы | `GET/POST/PATCH /api/pricing-tiers` | owner |
| Клиенты | `GET/POST/PATCH/DELETE /api/clients` | owner, manager; call_center — ограниченный просмотр |
| Графики | `GET/POST /api/clients/{id}/installment-plans` | owner, manager |
| План платежей | `GET /api/clients/{id}/installment-plans/{plan_id}/payment-schedule` | owner, manager |
| Платежи | `GET/POST/DELETE /api/payments` | owner, manager |

При создании клиента автоматически генерируется график рассрочки по тарифной сетке.

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Приложение: http://localhost:3000

Локально API проксируется через Next.js rewrite (`/api` → `http://localhost:8000/api`).

| Путь | Описание |
|------|----------|
| `/login` | Вход |
| `/` | Дашборд |
| `/clients` | Список клиентов |
| `/clients/[id]` | Карточка клиента |
| `/pricing` | Тарифы (owner) |

## Запуск через Docker

Требуется [Docker Desktop](https://www.docker.com/products/docker-desktop/) (или Docker Engine + Compose).

### Локально (с PostgreSQL в контейнере)

```bash
# из корня репозитория
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.local.yml up --build -d
```

Миграции и seed выполняются автоматически при старте backend.

| Сервис   | Адрес |
|----------|-------|
| Приложение (nginx) | http://localhost |
| API health | http://localhost/api/health |
| API docs | http://localhost/api/docs |

### Проверка релиза и восстановление

- Перед выкладкой дождитесь обеих проверок `Release checks` в GitHub Actions. `web` проверяет
  TypeScript, ESLint и сборку Next.js; `api` поднимает отдельный PostgreSQL 16, прогоняет
  миграции, проверяет восстановление и выполняет pytest. Для автоматического деплоя по push
  сделайте обе проверки обязательными **до слияния** в `main`: сам workflow не блокирует Timeweb.
- Релиз `0.2.0`: переход с `s1t2u3v4w22` на `a9b0c1d2e30` (восемь ревизий).
  Для существующей локальной базы из `backend` выполните `python -m alembic upgrade head`
  после создания резервной копии. Для Docker это делает entrypoint. Обновляйте API и интерфейс
  вместе: для нового платежа рассрочки нужен UUID `operation_id`, для возврата — также
  `refund_of_payment_id`. Повторяйте неуспешный запрос с тем же UUID и тем же содержимым.
  Для идентификации сборки можно задать `RELEASE_VERSION` в Compose, проверить `/api/health`.
- Перед обновлением рабочей базы создайте снимок в Managed PostgreSQL, запишите время и текущую
  ревизию. Восстановите копию в **отдельную закрытую базу** без приложения, рассылок и фоновых
  отправок. Сравните количество контрактов, суммы платежей минус возвраты, сверки и размеры
  документов `civil_case_documents.file_data` с оригиналом на момент снимка. Проверьте миграции
  на этой копии. При ошибке не откатывайте историю сверок через `downgrade`: сохраните неудачную
  базу, сверьте появившиеся после снимка операции и возвращайте прежний код вместе с совместимой БД.
- Еженедельная проверка по понедельникам и ручной запуск workflow используют `pg_dump`/`pg_restore`
  только с синтетическими данными. Они не проверяют доступность реальных снимков Timeweb.
  Отдельную репетицию восстановления снимка выполняйте ежемесячно, фиксируя время восстановления.
- После обновления откройте **Договоры → Проверить графики**. Старые расхождения требуют
  ручной сверки: в расчётах берётся последний график, при нескольких графиках запись платежей
  блокируется. Архив не удаляет поступления. Старые способы оплаты остаются «Не указан».
  В старых сверках нет снимка операций — для дальнейшего сравнения нужна повторная сверка.
- Проверка Web Push запускается на конкретном устройстве. Принятие сообщения сервисом
  доставки не подтверждает показ на экране; на iPhone проверьте открытие уведомления
  из установленного на экран «Домой» приложения.

### Timeweb Cloud (App Platform)

В корне лежит `docker-compose.yml` для [App Platform Docker Compose](https://timeweb.cloud/docs/apps/deploying-with-docker-compose):

- **nginx** — первый сервис (на него вешается домен), порт `9000`
- **PostgreSQL** — Managed DB в Timeweb (не в compose, т.к. volumes запрещены)
- миграции и seed — при старте backend
- имена контейнеров **не фиксируются** (`container_name` нет у nginx/frontend/backend) —
  Compose сам даёт имена вида `<project>-backend-1`

#### Если деплой упал: `container name is already in use`

Сборка образа тут ни при чём: новый деплой не смог создать контейнер, потому что
старый с тем же именем остался после прошлого запуска.

**Что сделать один раз** (SSH на ноду App Platform или консоль Timeweb):

```bash
# посмотреть «зависшие» контейнеры проекта
docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}' | grep -E 'backend|frontend|nginx'

# удалить конфликтующий (подставьте имя/ID из ошибки, например ...-backend-1)
docker rm -f <container_id_or_name>

# или снести все остановленные контейнеры compose-проекта и сирот
docker compose -f docker-compose.yml down --remove-orphans
docker container prune -f
```

После очистки **перезапустите деплой** в панели Timeweb.

Если платформа уже подняла новый набор с другим суффиксом (`-f58aaf25-...`) —
сайт может работать; старые контейнеры всё равно лучше удалить, чтобы следующий
деплой снова не упёрся в Conflict.

Остановка локального стека:

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml down
```

С удалением данных PostgreSQL:

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml down -v
```

### Сервисы в docker-compose

- **postgres** — только в `docker-compose.local.yml` (PostgreSQL 16)
- **backend** — FastAPI (uvicorn :8000)
- **frontend** — Next.js standalone (:3000)
- **nginx** — reverse proxy: `/` → frontend, `/api/` → backend

## Документация

Техническое задание: [ТЗ_SaaS_рассрочка.md](./ТЗ_SaaS_рассрочка.md)
