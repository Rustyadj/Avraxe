ALTER TABLE agent_objectives DROP CONSTRAINT agent_objectives_planner_mode_check;
ALTER TABLE agent_objectives ADD CONSTRAINT agent_objectives_planner_mode_check
  CHECK (planner_mode IN ('external', 'model', 'hermes'));
