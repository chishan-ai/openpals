# OpenPals (`openpals`)

Multiplayer shared rooms and multi-agent collaboration plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

## Install

### Inside DeepSeek Harness (Desktop or Web)
Ask your agent in chat:
> Install the `openpals` plugin from npm

Or via CLI:
```sh
dsh plugin --profile web add openpals
dsh --profile web
```

### Quick CLI Launch
```sh
# Host a room across networks (free zero-config E2EE tunnel)
npx openpals host --name "Team Room" --tunnel

# Join a room securely
npx openpals join
```
