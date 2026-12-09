describe("chrome content gutter", () => {
  it("removes aurora's phone padding for the full-bleed view", () => {
    cy.viewport(393, 844);
    cy.mount(<div className="chrome-content">content</div>);
    cy.get(".chrome-content").should(($el) => {
      expect(getComputedStyle($el[0]).paddingLeft).to.eq("0px");
    });
  });
});
