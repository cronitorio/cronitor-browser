'use server';

export async function failingAction(id: string): Promise<string> {
  throw new Error(`server action boom ${id}`);
}
