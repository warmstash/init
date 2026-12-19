set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

check: lint typecheck test build

lint:
    npm run lint

typecheck:
    npm run typecheck

test:
    npm test

build:
    npm run build
