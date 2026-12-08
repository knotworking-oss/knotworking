# Plan: risk register

Item 17 of [modular industries](modular-industries.md). An opt-in `risk` module for enterprise
risks, with Tasks, Governance and HSE as soft dependencies.

## Decisions

1. **Scoring.** Each axis has five workspace-configurable labels. The product determines the
   band from ascending upper bounds ending at 25, with a label and colour per band. Current risks
   use the current matrix. Reviews preserve both ratings and their labels, scores and bands.
2. **Review cadence.** Use calendar days in the workspace time zone. A recorded review advances
   the next date from the review day. The sweep tells an eligible owner or the module managers
   once per due occurrence. Closed risks stay in the register and leave the heat map and sweep.
3. **Treatment and evidence.** Actions can stand alone or link to a task. Creating the task and
   linking it is one transaction. Objective and HSE references require access to their modules.
   Risk attachments use the platform registry. Risk activity and reviews are append-only.
4. **Access.** Read covers the register, matrix and history. Write covers risks, controls, treatment
   and references. Manage is required to change the workspace matrix. Matrix changes and task
   creation use opt-in token actions. Recording a review requires a signed-in person.

## Delivery

1. **Server.** Register the module, schema, API, sync invalidations, search, attachments, audit
   history and notifications. Test scoring, write boundaries, review history and soft links.
2. **Web.** Add a filterable register, residual heat map, risk detail and a matrix editor.
3. **MCP.** Add register resources and a small set of management tools, with access-aware discovery.
