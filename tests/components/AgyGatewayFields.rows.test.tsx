import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Form } from "@/components/ui/form";
import { useForm } from "react-hook-form";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  AgyGatewayFields,
  agyGatewayFromSettings,
  agyModelIds,
  type AgyGatewayDraft,
} from "@/components/providers/forms/AgyGatewayFields";

let latest: AgyGatewayDraft | null = null;

function Harness({
  models,
  caCertPath,
}: {
  models: string[];
  caCertPath?: string;
}) {
  const form = useForm();
  const [value, setValue] = useState(() =>
    agyGatewayFromSettings({ gateway: { models, caCertPath } }),
  );
  latest = value;
  const [queryClient] = useState(() => new QueryClient());
  return (
    <QueryClientProvider client={queryClient}>
      <Form {...form}>
        <AgyGatewayFields
          value={value}
          onChange={setValue}
          apiKey="k"
          baseUrl="https://relay.example"
        />
      </Form>
    </QueryClientProvider>
  );
}

const ids = () => (latest ? agyModelIds(latest) : []);

describe("Antigravity gateway model rows", () => {
  it("shows the empty hint when no model is set", () => {
    render(<Harness models={[]} />);
    expect(
      screen.getByText("provider.form.agy.modelsEmpty"),
    ).toBeInTheDocument();
  });

  it("adds, edits, promotes and deletes rows", () => {
    render(<Harness models={["a", "b"]} />);
    expect(
      screen.getByText("provider.form.agy.defaultModel"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "provider.form.agy.setDefaultModel" }),
    );
    expect(ids()).toEqual(["b", "a"]);

    fireEvent.click(
      screen.getByRole("button", {
        name: /providerForm.addStackModel|手动添加/,
      }),
    );
    const inputs = screen.getAllByRole("textbox", {
      name: "provider.form.agy.models",
    });
    fireEvent.change(inputs[2], { target: { value: "c" } });
    expect(ids()).toEqual(["b", "a", "c"]);

    fireEvent.click(
      screen.getAllByRole("button", { name: "common.delete" })[0],
    );
    expect(ids()).toEqual(["a", "c"]);
  });

  it("edits display name and limits in the expanded options", () => {
    render(<Harness models={["a"]} />);
    fireEvent.click(
      screen.getByRole("button", { name: "provider.form.agy.modelOptions" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "provider.form.agy.displayName" }),
      { target: { value: "Model A" } },
    );
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "provider.form.agy.maxOutputTokens",
      }),
      { target: { value: "32000" } },
    );
    expect(
      screen.getByText("provider.form.agy.outputNeedsContext"),
    ).toBeInTheDocument();
    fireEvent.change(
      screen.getByRole("textbox", { name: "provider.form.agy.contextWindow" }),
      { target: { value: "64000" } },
    );
    expect(
      screen.queryByText("provider.form.agy.outputNeedsContext"),
    ).not.toBeInTheDocument();
    expect(latest?.models[0]).toMatchObject({
      displayName: "Model A",
      maxTokens: "64000",
      maxOutputTokens: "32000",
    });
  });

  it("keeps headers and the CA path folded until one is set", () => {
    render(<Harness models={["a"]} />);
    expect(
      screen.queryByRole("textbox", { name: "provider.form.agy.caCertPath" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /advancedOptionsToggle/ }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "provider.form.agy.caCertPath" }),
      {
        target: { value: "/ca.pem" },
      },
    );
    expect(latest?.caCertPath).toBe("/ca.pem");
    expect(
      screen.getByText("provider.form.agy.caCertDirectOnly"),
    ).toBeInTheDocument();
  });

  it("opens the advanced section when a CA path is already saved", () => {
    render(<Harness models={["a"]} caCertPath="/ca.pem" />);
    expect(
      screen.getByRole("textbox", { name: "provider.form.agy.caCertPath" }),
    ).toHaveValue("/ca.pem");
  });

  it("toggles provider-level and per-model non-streaming buttons", () => {
    render(<Harness models={["a", "b"]} />);

    const modelButtons = screen.getAllByRole("button", {
      name: "provider.form.agy.modelStreamOffEnable",
    });
    expect(modelButtons).toHaveLength(2);
    expect(modelButtons[0]).toHaveAttribute("aria-pressed", "false");

    // 单独把第一个模型设为非流
    fireEvent.click(modelButtons[0]);
    expect(latest?.streamOff).toBe(false);
    expect(latest?.models[0].streamOff).toBe(true);
    expect(latest?.models[1].streamOff).toBeUndefined();
    expect(
      screen.getByRole("button", {
        name: "provider.form.agy.modelStreamOffDisable",
      }),
    ).toHaveAttribute("aria-pressed", "true");

    // 打开供应商级非流：未覆盖的 b 继承非流
    fireEvent.click(
      screen.getByRole("switch", { name: "provider.form.agy.streamOff" }),
    );
    expect(latest?.streamOff).toBe(true);
    const inheritedButtons = screen.getAllByRole("button", {
      name: "provider.form.agy.modelStreamOffInherited",
    });
    expect(inheritedButtons).toHaveLength(2);

    // 在供应商开启非流时把 b 单独改回流式
    fireEvent.click(inheritedButtons[1]);
    expect(latest?.models[1].streamOff).toBe(false);
    expect(
      screen.getByRole("button", {
        name: "provider.form.agy.modelStreamOffOverrideStream",
      }),
    ).toHaveAttribute("aria-pressed", "false");
  });
});
