SSH_KEY := ./deploy_key
BRANCH  := $(shell git rev-parse --abbrev-ref HEAD)

.PHONY: push
push:
	GIT_SSH_COMMAND="ssh -F /dev/null -i $(SSH_KEY) -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" git push -u origin $(BRANCH)
