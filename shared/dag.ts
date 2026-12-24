export type Todo = {
  id: string;
  identifier: string;
  title: string;
  url: string;
  dueDate?: string;
  place?: { lat: number; lng: number; radiusM?: number };
  dependsOn: string[];
  done: boolean;
  blocked?: boolean;
};

export type Dag = {
  todos: Todo[];
  warnings: string[];
};

export function buildDag(input: Todo[]): Dag {
  const byId = new Map(input.map((todo) => [todo.id, { ...todo, dependsOn: [...todo.dependsOn] }]));
  const warnings: string[] = [];

  for (const todo of byId.values()) {
    todo.dependsOn = todo.dependsOn.filter((dependency) => {
      if (byId.has(dependency) || dependency.startsWith("external:")) return true;
      warnings.push(`unknown_dependency:${todo.identifier}:${dependency}`);
      return false;
    });
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const stack: string[] = [];
  const cyclic = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      const start = stack.indexOf(id);
      for (const member of stack.slice(start)) cyclic.add(member);
      return;
    }
    visiting.add(id);
    stack.push(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dependency)) visit(dependency);
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of byId.keys()) visit(id);

  if (cyclic.size > 0) {
    for (const id of cyclic) {
      const todo = byId.get(id);
      if (todo) todo.blocked = true;
    }
    warnings.push(`dependency_cycle:${[...cyclic].sort().join(",")}`);
  }
  return { todos: [...byId.values()], warnings };
}

export function readySet(todos: Todo[]): Todo[] {
  const open = new Set(todos.filter((todo) => !todo.done).map((todo) => todo.id));
  return todos.filter(
    (todo) =>
      !todo.done &&
      !todo.blocked &&
      todo.dependsOn.every((dependency) => !dependency.startsWith("external:") && !open.has(dependency)),
  );
}
